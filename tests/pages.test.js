// Every GET page must render (200) for a role that is allowed there. These
// are deliberately dumb smoke tests: view/template wiring is where
// server-rendered apps regress silently, and no other suite hits every page.

import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { makeTestContext, makeUser, sessionCookie } from './helpers.js';
import { createEvent, createShift, setEventStatus } from '../app/domain/catalog.js';
import { signupForShift } from '../app/domain/scheduling.js';
import { checkIn } from '../app/domain/attendance.js';

const H = 3600_000, D = 24 * H;

describe('page render smoke', () => {
  let ctx, app, admin, coordinator, volunteer, event, shift, other;

  beforeAll(async () => {
    ({ ctx, app } = await makeTestContext());
    admin = await makeUser(ctx, { role: 'admin', first: 'Ada', last: 'Admin', email: 'admin@example.invalid' });
    coordinator = await makeUser(ctx, { role: 'coordinator', email: 'coord@example.invalid' });
    volunteer = await makeUser(ctx, { first: 'Val', last: 'Unteer', email: 'val@example.invalid' });
    other = await makeUser(ctx, { first: 'Pen', last: 'Ding', email: 'pending@example.invalid', status: 'pending' });

    const start = new Date(Date.now() + 3 * D).toISOString();
    const end = new Date(Date.now() + 3 * D + 4 * H).toISOString();
    event = await createEvent(ctx, admin.personId, { title: 'Studio Day', startAt: start, endAt: end });
    shift = (await createShift(ctx, admin.personId, event.eventId, { title: 'Doors', startAt: start, endAt: end, capacity: 3 })).shift;
    await setEventStatus(ctx, admin.personId, event.eventId, 'published');
    await signupForShift(ctx, { personId: volunteer.personId, shiftId: shift.shiftId });
    await checkIn(ctx, { actorId: admin.personId, shiftId: shift.shiftId, personId: volunteer.personId });
    await checkIn(ctx, { actorId: admin.personId, shiftId: shift.shiftId, personId: volunteer.personId, idempotencyKey: 'smoke-1' });
  });

  async function ok(cookie, path, status = 200) {
    const req = request(app).get(path);
    if (cookie) req.set('Cookie', cookie);
    const res = await req;
    if (res.status !== status) {
      throw new Error(`GET ${path} -> ${res.status} (expected ${status})\n${String(res.text).slice(0, 400)}`);
    }
    return res;
  }

  describe('anonymous', () => {
    for (const path of ['/', '/volunteer/apply', '/volunteer/pending', '/events', '/signin', '/healthz', '/dev/outbox']) {
      it(`renders ${path}`, async () => { await ok(null, path); });
    }
    it('renders the public event page', async () => { await ok(null, `/events/${event.eventId}`); });
    it('renders the verify-email error path', async () => { await ok(null, '/verify-email?token=garbage'); });
  });

  describe('volunteer', () => {
    for (const path of ['/dashboard', '/profile', '/my-data.json']) {
      it(`renders ${path}`, async () => { await ok(sessionCookie(volunteer), path); });
    }
  });

  describe('coordinator', () => {
    it('redirects /coordinator to events', async () => { await ok(sessionCookie(coordinator), '/coordinator', 302); });
    const routes = [
      ['events list', () => '/coordinator/events', 200],
      ['new event', () => '/coordinator/events/new', 200],
      ['event detail', () => `/coordinator/events/${event.eventId}`, 200],
      ['event edit', () => `/coordinator/events/${event.eventId}/edit`, 200],
      ['roster', () => `/coordinator/shifts/${shift.shiftId}/roster`, 200],
      ['assign', () => `/coordinator/shifts/${shift.shiftId}/assign`, 200],
      ['missing shift', () => '/coordinator/shifts/does-not-exist/roster', 404],
    ];
    for (const [name, pathFn, status] of routes) {
      it(`renders coordinator ${name}`, async () => { await ok(sessionCookie(coordinator), pathFn(), status); });
    }
  });

  describe('admin', () => {
    const routes = [
      ['applicants', () => '/admin/applicants'],
      ['people', () => '/admin/people'],
      ['person detail', () => `/admin/people/${other.personId}`],
      ['settings', () => '/admin/settings'],
      ['flags', () => '/admin/flags'],
      ['audit', () => '/admin/audit'],
      ['templates', () => '/admin/templates'],
      ['template detail', () => '/admin/templates?name=signup_confirm'],
      ['reports', () => '/admin/reports'],
      ['reports detail', () => '/admin/reports?groupBy=event&detail=quarter&from=2020&to=2030'],
      ['volunteers csv', () => '/admin/exports/volunteers.csv'],
      ['signups csv', () => '/admin/exports/signups.csv'],
    ];
    for (const [name, pathFn] of routes) {
      it(`renders admin ${name}`, async () => { await ok(sessionCookie(admin), pathFn()); });
    }
  });
});
