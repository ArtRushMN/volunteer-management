// Public routes (REQUIREMENTS §10.1 Canva entry points): /, /volunteer/apply,
// /events, /events/:id, /verify-email. Auth-free, tolerant of missing query
// params, brand-forward. Signups require sign-in.

import { Router } from 'express';
import { listPublicEvents, getEvent, shiftsForEvent } from '../domain/catalog.js';
import { createApplicant, consumeVerifyToken } from '../domain/people.js';
import { applySchema } from '../lib/validation.js';
import { rateLimit } from '../lib/auth.js';
import { clientIp } from '../lib/http.js';
import { hoursBetween, fmtDateTime } from '../lib/dates.js';
import { getPerson } from '../domain/people.js';

export function publicRoutes(ctx) {
  const r = Router();

  r.get('/', (req, res) => {
    res.render('home', { title: 'Volunteer with ArtRush MN' });
  });

  // FR-101 — public application. ?source= and ?ref= are stored for
  // attribution only and are never read by authorization code (§10.1).
  r.get('/volunteer/apply', (req, res) => {
    res.render('apply', {
      title: 'Become a Volunteer',
      form: { source: req.query.source ?? '', ref: req.query.ref ?? '' },
      errors: {},
    });
  });

  r.post('/volunteer/apply', async (req, res, next) => {
    try {
      const rl = await rateLimit(ctx, { key: `apply:${clientIp(req)}`, limit: 10, windowMs: 3600_000 });
      if (!rl.allowed) {
        return res.status(429).render('error', { title: 'Too many requests', message: 'Please try again in a little while.' });
      }
      const parsed = applySchema.safeParse(req.body);
      if (!parsed.success) {
        const errors = {};
        for (const issue of parsed.error.issues) errors[issue.path[0]] = issue.message;
        return res.status(400).render('apply', { title: 'Become a Volunteer', form: req.body, errors });
      }
      // FR-103: SMS opt-in requires the explicit checkbox; consent text and
      // source are captured with a timestamp in the domain layer.
      await createApplicant(ctx.store, { ...parsed.data, source: req.query.source || null, ref: req.query.ref || null }, req.baseUrl);
      res.redirect('/volunteer/pending');
    } catch (e) {
      next(e);
    }
  });

  r.get('/volunteer/pending', (req, res) => {
    res.render('pending', { title: 'Check your email' });
  });

  // FR-102 / FR-202 — single-use verification link.
  r.get('/verify-email', async (req, res, next) => {
    try {
      const result = await consumeVerifyToken(ctx.store, req.query.token);
      res.render('verify_result', { title: 'Email verification', result });
    } catch (e) {
      next(e);
    }
  });

  // FR-402/FR-506 — public events list (published only).
  r.get('/events', async (req, res, next) => {
    try {
      const events = await listPublicEvents(ctx.store, { now: ctx.clock.now() });
      const upcoming = events.filter((e) => !e.endAt || new Date(e.endAt) >= ctx.clock.now());
      const past = events.filter((e) => e.endAt && new Date(e.endAt) < ctx.clock.now()).reverse();
      res.render('events', { title: 'Events', events: upcoming, past, fmtDateTime });
    } catch (e) {
      next(e);
    }
  });

  r.get('/events/:eventId', async (req, res, next) => {
    try {
      const event = await getEvent(ctx.store, req.params.eventId);
      if (!event || event.status !== 'published') {
        return res.status(404).render('error', { title: 'Event not found', message: 'That event does not exist or is not published.' });
      }
      const shifts = await shiftsForEvent(ctx.store, event.eventId);
      let mySignups = new Map();
      if (req.user) {
        const mine = await ctx.store.query('Signup', { index: 'personSignups', pk: req.user.personId });
        mySignups = new Map(mine.filter((s) => s.status !== 'cancelled').map((s) => [s.shiftId, s]));
      }
      res.render('event_detail', {
        title: event.title,
        event,
        shifts,
        mySignups,
        hoursBetween,
        fmtDateTime,
      });
    } catch (e) {
      next(e);
    }
  });

  return r;
}
