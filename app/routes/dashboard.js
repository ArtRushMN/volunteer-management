// Volunteer self-service: dashboard, profile, availability, my data,
// signup/cancel from event pages (FR-201–202, FR-501–503, FR-1201–1202).

import { Router } from 'express';
import { requireAuth, requireRole, flash, clearCookie } from '../lib/http.js';
import { destroySession, SESSION_COOKIE } from '../lib/auth.js';
import { signupForShift, cancelSignup, Conflict } from '../domain/scheduling.js';
import { updateOwnProfile, requestEmailChange, forceSignOut } from '../domain/people.js';
import { exportPersonData, anonymizePerson } from '../domain/privacy.js';
import { hoursThisQuarter } from '../domain/reporting.js';
import { profileSchema, emailChangeSchema, availabilitySchema } from '../lib/validation.js';
import { fmtDateTime, fmtTime } from '../lib/dates.js';
import { ulid } from '../lib/ids.js';

export function dashboardRoutes(ctx) {
  const r = Router();
  const active = [requireAuth, requireRole('volunteer')];

  r.get('/dashboard', ...active, async (req, res, next) => {
    try {
      const mine = await ctx.store.query('Signup', { index: 'personSignups', pk: req.user.personId });
      const live = mine.filter((s) => ['confirmed', 'waitlisted'].includes(s.status));
      const now = ctx.clock.now();
      const upcoming = live.filter((s) => new Date(s.shiftEndAt) >= now).sort((a, b) => (a.shiftStartAt < b.shiftStartAt ? -1 : 1));
      const past = mine.filter((s) => s.status === 'completed' || s.status === 'no_show' || (s.status === 'confirmed' && new Date(s.shiftEndAt) < now));
      const pastHours = past.reduce((sum, s) => sum + (s.actualHours ?? 0), 0);
      const quarterHours = await hoursThisQuarter(ctx.store, req.user.personId, now);
      const events = new Map();
      const shifts = new Map();
      for (const s of [...upcoming, ...past].slice(0, 40)) {
        if (s.eventId && !events.has(s.eventId)) events.set(s.eventId, await ctx.store.get('Event', { eventId: s.eventId }));
        if (!shifts.has(s.shiftId)) shifts.set(s.shiftId, await ctx.store.get('Shift', { shiftId: s.shiftId }));
      }
      const profile = await ctx.store.get('VolunteerProfile', { personId: req.user.personId });
      res.render('dashboard', {
        title: 'My dashboard',
        upcoming, past, pastHours, quarterHours, events, shifts, profile,
        fmtDateTime,
      });
    } catch (e) {
      next(e);
    }
  });

  // FR-501 — one-click signup from the event page.
  r.post('/events/:eventId/signup', ...active, async (req, res, next) => {
    try {
      const result = await signupForShift(ctx, { personId: req.user.personId, shiftId: String(req.body.shiftId ?? '') });
      const msg = result.status === 'confirmed' ? 'You are signed up — check your email for the confirmation.' : 'This shift is full, so you are on the waitlist. We will email you if a spot opens.';
      flash(res, 'ok', msg);
      res.redirect(`/events/${req.params.eventId}`);
    } catch (e) {
      if (e instanceof Conflict) {
        flash(res, 'error', friendly(e));
        return res.redirect(`/events/${req.params.eventId}`);
      }
      next(e);
    }
  });

  // FR-503 — cancel own signup.
  r.post('/events/:eventId/cancel', ...active, async (req, res, next) => {
    try {
      await cancelSignup(ctx, { shiftId: String(req.body.shiftId ?? ''), personId: req.user.personId });
      flash(res, 'ok', 'Your signup was canceled.');
      res.redirect(`/events/${req.params.eventId}`);
    } catch (e) {
      if (e instanceof Conflict) {
        flash(res, 'error', friendly(e));
        return res.redirect(`/events/${req.params.eventId}`);
      }
      next(e);
    }
  });

  // FR-201 — view/edit name, email, phone, interests, availability.
  r.get('/profile', ...active, async (req, res, next) => {
    try {
      const profile = await ctx.store.get('VolunteerProfile', { personId: req.user.personId }) ?? { interests: [] };
      const availability = await ctx.store.query('Availability', { pk: req.user.personId });
      res.render('profile', { title: 'My profile', profile, availability, fmtTime });
    } catch (e) {
      next(e);
    }
  });

  r.post('/profile', ...active, async (req, res, next) => {
    try {
      const parsed = profileSchema.safeParse(req.body);
      if (!parsed.success) {
        const errors = {};
        for (const issue of parsed.error.issues) errors[issue.path[0]] = issue.message;
        const profile = await ctx.store.get('VolunteerProfile', { personId: req.user.personId }) ?? { interests: [] };
        const availability = await ctx.store.query('Availability', { pk: req.user.personId });
        return res.status(400).render('profile', { title: 'My profile', profile, availability, errors, fmtTime });
      }
      await updateOwnProfile(ctx, req.user.personId, parsed.data);
      // interests live on the VolunteerProfile
      const interests = String(req.body.interests ?? '').split(/[,;]/).map((s) => s.trim()).filter(Boolean);
      const key = { personId: req.user.personId };
      const existing = await ctx.store.get('VolunteerProfile', key);
      if (existing) await ctx.store.update('VolunteerProfile', key, { set: { interests } });
      else await ctx.store.put('VolunteerProfile', { ...key, skills: [], interests, bio: '', preferredLocations: [], joinedAt: new Date().toISOString(), lastActiveAt: null, hourGoal: null });
      flash(res, 'ok', 'Profile saved.');
      res.redirect('/profile');
    } catch (e) {
      next(e);
    }
  });

  // FR-202 — email changes need re-verification at the new address.
  r.post('/profile/email', ...active, async (req, res, next) => {
    try {
      const parsed = emailChangeSchema.safeParse(req.body);
      if (!parsed.success) {
        flash(res, 'error', 'Enter a valid new email address.');
        return res.redirect('/profile');
      }
      const result = await requestEmailChange(ctx.store, req.user.personId, parsed.data.email, req.baseUrl);
      if (!result.ok && result.error === 'email_taken') flash(res, 'error', 'That email is already in use by another account.');
      else if (!result.ok) flash(res, 'error', 'Could not start that email change.');
      else flash(res, 'ok', 'Check your new inbox: confirm the address and it becomes your sign-in email.');
      res.redirect('/profile');
    } catch (e) {
      next(e);
    }
  });

  r.post('/profile/email-opt-in', ...active, async (req, res, next) => {
    try {
      const cur = await ctx.store.get('Person', { personId: req.user.personId });
      await ctx.store.update('Person', { personId: req.user.personId }, { set: { emailOptIn: !cur.emailOptIn, updatedAt: new Date().toISOString() } });
      flash(res, 'ok', cur.emailOptIn ? 'Reminder emails are off.' : 'Reminder emails are on.');
      res.redirect('/profile');
    } catch (e) {
      next(e);
    }
  });

  // FR-201 — availability windows (weekday + time in America/Chicago).
  r.post('/profile/availability', ...active, async (req, res, next) => {
    try {
      const parsed = availabilitySchema.safeParse(req.body);
      if (!parsed.success) {
        flash(res, 'error', 'Pick a weekday and a start/end time.');
        return res.redirect('/profile');
      }
      const { weekday, startTime, endTime } = parsed.data;
      if (endTime <= startTime) {
        flash(res, 'error', 'The end time must be after the start time.');
        return res.redirect('/profile');
      }
      await ctx.store.put('Availability', {
        personId: req.user.personId,
        availId: ulid(),
        kind: 'recurring',
        weekday,
        startTime,
        endTime,
        timezone: 'America/Chicago',
        specificDate: null,
        createdAt: new Date().toISOString(),
      });
      flash(res, 'ok', 'Availability added.');
      res.redirect('/profile');
    } catch (e) {
      next(e);
    }
  });

  r.post('/profile/availability/delete', ...active, async (req, res, next) => {
    try {
      await ctx.store.del('Availability', { personId: req.user.personId, availId: String(req.body.availId ?? '') });
      flash(res, 'ok', 'Availability removed.');
      res.redirect('/profile');
    } catch (e) {
      next(e);
    }
  });

  // FR-1201 — self data export.
  r.get('/my-data.json', ...active, async (req, res, next) => {
    try {
      const data = await exportPersonData(ctx.store, req.user.personId);
      res.setHeader('Content-Disposition', 'attachment; filename="artrushmn-my-data.json"');
      res.json(data);
    } catch (e) {
      next(e);
    }
  });

  // FR-1202 — volunteers may anonymize their own record (permission matrix:
  // self only). Hours stay in historical totals.
  r.post('/my-data/anonymize', ...active, async (req, res, next) => {
    try {
      if (req.body.confirm !== 'ANONYMIZE') {
        flash(res, 'error', 'Type ANONYMIZE to confirm.');
        return res.redirect('/profile');
      }
      const sessionHash = req.session.sessionHash;
      await anonymizePerson(ctx, req.user.personId, req.user.personId);
      await forceSignOut(ctx, req.user.personId, req.user.personId);
      if (sessionHash) await destroySession(ctx, sessionHash);
      clearCookie(res, SESSION_COOKIE);
      flash(res, 'ok', 'Your record has been anonymized. Thank you for your time with ArtRush MN.');
      res.redirect('/');
    } catch (e) {
      next(e);
    }
  });

  return r;
}

function friendly(e) {
  const messages = {
    already_signed_up: 'You are already signed up for that shift.',
    overlapping_shift: 'That overlaps another shift you are signed up for.',
    shift_not_found: 'That shift no longer exists.',
    event_not_published: 'That event is not open for signups.',
    person_not_active: 'Your account must be active to sign up.',
    not_signed_up: 'We could not find that signup.',
    concurrent_change_retry_again: 'That spot just changed; please try again.',
  };
  return messages[e.code] ?? 'Something changed; please try again.';
}
