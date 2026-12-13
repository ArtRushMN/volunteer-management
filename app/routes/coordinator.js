// Coordinator area: events & shifts CRUD, publish, roster, check-in,
// assignment (FR-401–402, FR-601–602, FR-801–804). Role checks server-side.

import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { requireRole, flash } from '../lib/http.js';
import {
  listEvents, getEvent, shiftsForEvent, createEvent, updateEvent, setEventStatus,
  createShift, updateShift, deleteShift,
} from '../domain/catalog.js';
import { rosterForShift, checkIn, checkOut, markNoShow, undoCheckIn } from '../domain/attendance.js';
import { assignVolunteer, cancelSignup, Conflict } from '../domain/scheduling.js';
import { listPeople } from '../domain/people.js';
import { eventSchema, shiftSchema } from '../lib/validation.js';
import { fmtDateTime } from '../lib/dates.js';
import { localFormToUtcIso } from '../lib/dates.js';

export function coordinatorRoutes(ctx) {
  const r = Router();
  const staff = requireRole('coordinator');

  r.get('/coordinator', staff, (req, res) => res.redirect('/coordinator/events'));

  // FR-401/402 — events list (all statuses) + create/edit/publish.
  r.get('/coordinator/events', staff, async (req, res, next) => {
    try {
      const events = (await listEvents(ctx.store)).reverse();
      res.render('coordinator/events', { title: 'Events', events, fmtDateTime });
    } catch (e) { next(e); }
  });

  r.get('/coordinator/events/new', staff, (req, res) => {
    res.render('coordinator/event_form', { title: 'New event', event: null, errors: {} });
  });

  r.post('/coordinator/events', staff, async (req, res, next) => {
    try {
      const parsed = eventSchema.safeParse(req.body);
      if (!parsed.success) return renderEventErrors(res, req, parsed, null);
      const event = await createEvent(ctx, req.user.personId, {
        ...parsed.data,
        startAt: localFormToUtcIso(parsed.data.startAt),
        endAt: localFormToUtcIso(parsed.data.endAt),
      });
      if (new Date(event.endAt) <= new Date(event.startAt)) {
        return res.status(400).render('error', { title: 'Check the times', message: 'The end time must be after the start time.' });
      }
      flash(res, 'ok', 'Event created as a draft. Add shifts, then publish.');
      res.redirect(`/coordinator/events/${event.eventId}`);
    } catch (e) { next(e); }
  });

  r.get('/coordinator/events/:eventId', staff, async (req, res, next) => {
    try {
      const event = await getEvent(ctx.store, req.params.eventId);
      if (!event) return res.status(404).render('error', { title: 'Not found', message: 'No such event.' });
      const shifts = await shiftsForEvent(ctx.store, event.eventId);
      const counts = new Map();
      for (const s of shifts) {
        const signups = await ctx.store.query('Signup', { pk: s.shiftId });
        counts.set(s.shiftId, {
          confirmed: signups.filter((x) => x.status === 'confirmed').length,
          waitlisted: signups.filter((x) => x.status === 'waitlisted').length,
        });
      }
      res.render('coordinator/event_detail', { title: event.title, event, shifts, counts, fmtDateTime, errors: {} });
    } catch (e) { next(e); }
  });

  r.get('/coordinator/events/:eventId/edit', staff, async (req, res, next) => {
    try {
      const event = await getEvent(ctx.store, req.params.eventId);
      if (!event) return res.status(404).render('error', { title: 'Not found', message: 'No such event.' });
      res.render('coordinator/event_form', { title: 'Edit event', event, errors: {} });
    } catch (e) { next(e); }
  });

  r.post('/coordinator/events/:eventId', staff, async (req, res, next) => {
    try {
      const parsed = eventSchema.safeParse(req.body);
      if (!parsed.success) {
        const event = await getEvent(ctx.store, req.params.eventId);
        return renderEventErrors(res, req, parsed, event);
      }
      await updateEvent(ctx, req.user.personId, req.params.eventId, {
        ...parsed.data,
        startAt: localFormToUtcIso(parsed.data.startAt),
        endAt: localFormToUtcIso(parsed.data.endAt),
      });
      flash(res, 'ok', 'Event updated.');
      res.redirect(`/coordinator/events/${req.params.eventId}`);
    } catch (e) { next(e); }
  });

  r.post('/coordinator/events/:eventId/publish', staff, async (req, res, next) => {
    try {
      const shifts = await shiftsForEvent(ctx.store, req.params.eventId);
      if (!shifts.length) {
        flash(res, 'error', 'Add at least one shift before publishing.');
        return res.redirect(`/coordinator/events/${req.params.eventId}`);
      }
      await setEventStatus(ctx, req.user.personId, req.params.eventId, 'published');
      flash(res, 'ok', 'Published — volunteers can now see and sign up for this event.');
      res.redirect(`/coordinator/events/${req.params.eventId}`);
    } catch (e) { next(e); }
  });

  r.post('/coordinator/events/:eventId/unpublish', staff, async (req, res, next) => {
    try {
      await setEventStatus(ctx, req.user.personId, req.params.eventId, 'draft');
      flash(res, 'ok', 'Event is back to draft (hidden from the public).');
      res.redirect(`/coordinator/events/${req.params.eventId}`);
    } catch (e) { next(e); }
  });

  // Shifts nested under an event.
  r.post('/coordinator/events/:eventId/shifts', staff, async (req, res, next) => {
    try {
      const parsed = shiftSchema.safeParse(req.body);
      if (!parsed.success) {
        const event = await getEvent(ctx.store, req.params.eventId);
        const shifts = await shiftsForEvent(ctx.store, req.params.eventId);
        const errors = {};
        for (const issue of parsed.error.issues) errors[issue.path[0]] = issue.message;
        return res.status(400).render('coordinator/event_detail', { title: event.title, event, shifts, counts: new Map(), fmtDateTime, errors });
      }
      const result = await createShift(ctx, req.user.personId, req.params.eventId, {
        ...parsed.data,
        startAt: localFormToUtcIso(parsed.data.startAt),
        endAt: localFormToUtcIso(parsed.data.endAt),
      });
      if (!result.ok && result.error === 'bad_times') {
        flash(res, 'error', 'Shift end must be after start.');
      } else {
        flash(res, 'ok', 'Shift added.');
      }
      res.redirect(`/coordinator/events/${req.params.eventId}`);
    } catch (e) { next(e); }
  });

  r.post('/coordinator/shifts/:shiftId/update', staff, async (req, res, next) => {
    try {
      const parsed = shiftSchema.safeParse(req.body);
      if (!parsed.success) {
        flash(res, 'error', 'Check the shift fields (title, times, capacity).');
        return res.redirect(req.get('referer') ?? '/coordinator/events');
      }
      const result = await updateShift(ctx, req.user.personId, req.params.shiftId, {
        ...parsed.data,
        startAt: localFormToUtcIso(parsed.data.startAt),
        endAt: localFormToUtcIso(parsed.data.endAt),
      });
      if (!result.ok && result.error === 'capacity_below_confirmed') {
        flash(res, 'error', `Capacity cannot go below the ${result.min} volunteers already confirmed.`);
      } else if (!result.ok && result.error === 'bad_times') {
        flash(res, 'error', 'Shift end must be after start.');
      } else {
        flash(res, 'ok', 'Shift updated.');
      }
      res.redirect(req.get('referer') ?? '/coordinator/events');
    } catch (e) { next(e); }
  });

  r.post('/coordinator/shifts/:shiftId/delete', staff, async (req, res, next) => {
    try {
      const result = await deleteShift(ctx, req.user.personId, req.params.shiftId);
      if (!result.ok && result.error === 'has_confirmed_signups') {
        flash(res, 'error', 'This shift has confirmed volunteers. Cancel their signups first.');
      } else {
        flash(res, 'ok', 'Shift deleted.');
      }
      res.redirect(req.get('referer') ?? '/coordinator/events');
    } catch (e) { next(e); }
  });

  // FR-801/802 — roster with search + check-in controls.
  r.get('/coordinator/shifts/:shiftId/roster', staff, async (req, res, next) => {
    try {
      const shift = await ctx.store.get('Shift', { shiftId: req.params.shiftId });
      if (!shift) return res.status(404).render('error', { title: 'Not found', message: 'No such shift.' });
      const event = await getEvent(ctx.store, shift.eventId);
      let rows = await rosterForShift(ctx.store, shift.shiftId);
      const q = String(req.query.q ?? '').trim().toLowerCase();
      if (q) rows = rows.filter((row) => row.name.toLowerCase().includes(q) || (row.person.email ?? '').includes(q) || (row.person.phone ?? '').includes(q));
      // One nonce per render: retries of the same page replay safely,
      // while a fresh page (e.g. check-in after an undo) gets new keys.
      const nonce = randomBytes(8).toString('hex');
      res.render('coordinator/roster', { title: `Roster — ${shift.title}`, shift, event, rows, q, nonce, fmtDateTime });
    } catch (e) { next(e); }
  });

  // FR-804/806 — check-in / check-out / no-show (HTML form posts; the
  // idempotency key rides with the form so a retry on flaky signal is safe).
  r.post('/coordinator/shifts/:shiftId/check-in', staff, withShiftPerson, async (req, res, next) => {
    try {
      await checkIn(ctx, {
        actorId: req.user.personId, shiftId: req.params.shiftId, personId: req.body.personId,
        idempotencyKey: req.body.idem ? String(req.body.idem) : null,
        actualHours: req.body.actualHours || null,
      });
      flash(res, 'ok', 'Checked in.');
      res.redirect(rosterUrl(req));
    } catch (e) { handleAttendanceError(e, req, res, next); }
  });

  r.post('/coordinator/shifts/:shiftId/check-out', staff, withShiftPerson, async (req, res, next) => {
    try {
      await checkOut(ctx, {
        actorId: req.user.personId, shiftId: req.params.shiftId, personId: req.body.personId,
        idempotencyKey: req.body.idem ? String(req.body.idem) : null,
        actualHours: req.body.actualHours || null,
      });
      flash(res, 'ok', 'Checked out; hours recorded.');
      res.redirect(rosterUrl(req));
    } catch (e) { handleAttendanceError(e, req, res, next); }
  });

  r.post('/coordinator/shifts/:shiftId/no-show', staff, withShiftPerson, async (req, res, next) => {
    try {
      await markNoShow(ctx, { actorId: req.user.personId, shiftId: req.params.shiftId, personId: req.body.personId });
      flash(res, 'ok', 'Marked as no-show.');
      res.redirect(rosterUrl(req));
    } catch (e) { handleAttendanceError(e, req, res, next); }
  });

  r.post('/coordinator/shifts/:shiftId/undo-check-in', staff, withShiftPerson, async (req, res, next) => {
    try {
      await undoCheckIn(ctx, { actorId: req.user.personId, shiftId: req.params.shiftId, personId: req.body.personId });
      flash(res, 'ok', 'Check-in undone.');
      res.redirect(rosterUrl(req));
    } catch (e) { handleAttendanceError(e, req, res, next); }
  });

  // FR-601/602 — assignment picker.
  r.get('/coordinator/shifts/:shiftId/assign', staff, async (req, res, next) => {
    try {
      const shift = await ctx.store.get('Shift', { shiftId: req.params.shiftId });
      if (!shift) return res.status(404).render('error', { title: 'Not found', message: 'No such shift.' });
      const event = await getEvent(ctx.store, shift.eventId);
      const q = String(req.query.q ?? '').trim();
      const existing = new Set((await ctx.store.query('Signup', { pk: shift.shiftId }))
        .filter((s) => ['confirmed', 'waitlisted'].includes(s.status)).map((s) => s.personId));
      const people = q ? (await listPeople(ctx.store, { q, status: 'active' })).filter((p) => !existing.has(p.personId)) : [];
      res.render('coordinator/assign', { title: `Assign — ${shift.title}`, shift, event, q, people, existing, fmtDateTime });
    } catch (e) { next(e); }
  });

  r.post('/coordinator/shifts/:shiftId/assign', staff, async (req, res, next) => {
    try {
      const override = req.body.override === 'on';
      await assignVolunteer(ctx, {
        actorId: req.user.personId,
        shiftId: req.params.shiftId,
        personId: String(req.body.personId ?? ''),
        overrideCapacity: override,
        reason: req.body.reason || null,
      });
      flash(res, 'ok', 'Volunteer assigned.');
      res.redirect(`/coordinator/shifts/${req.params.shiftId}/roster`);
    } catch (e) {
      if (e instanceof Conflict) {
        flash(res, 'error', friendly(e));
        return res.redirect(`/coordinator/shifts/${req.params.shiftId}/assign`);
      }
      next(e);
    }
  });

  // Coordinator cancel/remove (uses the same cancellation logic, audited).
  r.post('/coordinator/shifts/:shiftId/remove', staff, withShiftPerson, async (req, res, next) => {
    try {
      await cancelSignup(ctx, { shiftId: req.params.shiftId, personId: req.body.personId, actorId: req.user.personId });
      flash(res, 'ok', 'Volunteer removed from this shift.');
      res.redirect(rosterUrl(req));
    } catch (e) { handleAttendanceError(e, req, res, next); }
  });

  return r;
}

function rosterUrl(req) {
  return `/coordinator/shifts/${req.params.shiftId}/roster`;
}
function withShiftPerson(req, res, next) {
  if (!req.body.personId) {
    flash(res, 'error', 'Pick a volunteer first.');
    return res.redirect(rosterUrl(req));
  }
  next();
}
function handleAttendanceError(e, req, res, next) {
  if (e instanceof Conflict) {
    flash(res, 'error', friendly(e));
    return res.redirect(rosterUrl(req));
  }
  next(e);
}
function friendly(e) {
  const messages = {
    shift_not_found: 'That shift no longer exists.',
    not_signed_up: 'No active signup for that volunteer on this shift.',
    not_checked_in: 'That volunteer is not checked in yet.',
    overlapping_shift: 'That volunteer already has an overlapping shift.',
    already_signed_up: 'That volunteer is already on this shift.',
    person_not_active: 'Only active volunteers can be assigned.',
  };
  return messages[e.code] ?? 'Something changed; please try again.';
}

function renderEventErrors(res, req, parsed, event) {
  const errors = {};
  for (const issue of parsed.error.issues) errors[issue.path[0]] = issue.message;
  res.status(400).render('coordinator/event_form', { title: event ? 'Edit event' : 'New event', event: event ?? (req.body ?? {}), errors });
}
