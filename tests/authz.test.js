// Permission matrix (REQUIREMENTS §4, ARCHITECTURE §9.2): privileged routes
// deny anonymously and under-role with 403 — hiding links is never the
// control, and the live person's role is re-read every request.

import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { makeTestContext, makeUser, sessionCookie } from './helpers.js';
import { createEvent, createShift, setEventStatus } from '../app/domain/catalog.js';

const H = 3600_000, D = 24 * H;

describe('authorization matrix', () => {
  let ctx, app, shift;
  let anon = null;
  let volunteer, coordinator, admin, visitor;

  beforeEach(async () => {
    ({ ctx, app } = await makeTestContext());
    admin = await makeUser(ctx, { role: 'admin', email: 'admin@example.invalid' });
    coordinator = await makeUser(ctx, { role: 'coordinator', email: 'coord@example.invalid' });
    volunteer = await makeUser(ctx, { role: 'volunteer', email: 'vol@example.invalid' });
    visitor = await makeUser(ctx, { role: 'visitor', email: 'visit@example.invalid' });
    const start = new Date(Date.now() + 5 * D).toISOString();
    const end = new Date(Date.now() + 5 * D + 3 * H).toISOString();
    const event = await createEvent(ctx, admin.personId, { title: 'Matrix Event', startAt: start, endAt: end });
    shift = (await createShift(ctx, admin.personId, event.eventId, { title: 'S', startAt: start, endAt: end, capacity: 4 })).shift;
    await setEventStatus(ctx, admin.personId, event.eventId, 'published');
  });

  const staffOnly = [
    () => ['GET', '/coordinator/events'],
    () => ['GET', `/coordinator/shifts/${shift.shiftId}/roster`],
    () => ['GET', '/admin/applicants'],
    () => ['GET', '/admin/people'],
    () => ['GET', '/admin/reports'],
  ];
  const adminOnly = [
    () => ['GET', '/admin/flags'],
    () => ['GET', '/admin/audit'],
    () => ['GET', '/admin/settings'],
    () => ['GET', '/admin/templates'],
    () => ['GET', '/admin/exports/volunteers.csv'],
  ];

  async function expectStatus(user, method, path, status) {
    const req = request(app)[method.toLowerCase()](path);
    if (user) req.set('Cookie', sessionCookie(user));
    const res = await req;
    if (res.status !== status) throw new Error(`${method} ${path} -> ${res.status} (expected ${status})`);
  }

  it('anonymous callers get 403 on every privileged route', async () => {
    for (const make of [...staffOnly, ...adminOnly]) {
      const [method, path] = make();
      await expectStatus(anon, method, path, 403);
    }
  });

  it('volunteers (and visitors) get 403 on every privileged route', async () => {
    for (const user of [volunteer, visitor]) {
      for (const make of [...staffOnly, ...adminOnly]) {
        const [method, path] = make();
        await expectStatus(user, method, path, 403);
      }
    }
  });

  it('visitors cannot reach the volunteer dashboard', async () => {
    await expectStatus(visitor, 'GET', '/dashboard', 403);
    await expectStatus(volunteer, 'GET', '/dashboard', 200);
  });

  it('coordinators reach staff routes but not admin-only routes', async () => {
    for (const make of staffOnly) {
      const [method, path] = make();
      await expectStatus(coordinator, method, path, 200);
    }
    for (const make of adminOnly) {
      const [method, path] = make();
      await expectStatus(coordinator, method, path, 403);
    }
  });

  it('admins reach everything', async () => {
    for (const make of [...staffOnly, ...adminOnly]) {
      const [method, path] = make();
      await expectStatus(admin, method, path, 200);
    }
  });

  it('anonymous dashboard access redirects to sign-in (requireAuth, not 403)', async () => {
    const res = await request(app).get('/dashboard');
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/signin\?next=/);
  });

  it('role is re-read from the live Person per request (demote revokes at once)', async () => {
    const res = await request(app).get('/admin/reports').set('Cookie', sessionCookie(coordinator));
    expect(res.status).toBe(200);
    await ctx.store.update('Person', { personId: coordinator.personId }, { set: { role: 'volunteer' } });
    const after = await request(app).get('/admin/reports').set('Cookie', sessionCookie(coordinator));
    expect(after.status).toBe(403);
  });

  it('a demoted admin cannot mutate admin-only state', async () => {
    await ctx.store.update('Person', { personId: coordinator.personId }, { set: { role: 'volunteer' } });
    const res = await request(app)
      .post('/admin/rollups/rebuild')
      .set('Cookie', sessionCookie(coordinator))
      .send({ _csrf: coordinator.csrfToken });
    expect(res.status).toBe(403);
  });

  it('an active admin POST to the same route passes the guard', async () => {
    const res = await request(app)
      .post('/admin/rollups/rebuild')
      .set('Cookie', sessionCookie(admin))
      .send({ _csrf: admin.csrfToken });
    expect(res.status).toBe(302);
  });
});
