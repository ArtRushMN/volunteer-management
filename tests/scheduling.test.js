// Scheduling invariants beyond the §8 scenarios: no overbooking under
// concurrency (FR-502), overlap detection (FR-504), one promotion per freed
// slot (FR-503 / ARCHITECTURE §7.3), capacity floor, and coordinator
// assignment with capacity override (FR-601/602).

import { describe, it, expect, beforeEach } from 'vitest';
import { makeTestContext, makeUser } from './helpers.js';
import { createEvent, createShift, setEventStatus, updateShift } from '../app/domain/catalog.js';
import { signupForShift, cancelSignup, assignVolunteer, Conflict, hasOverlap } from '../app/domain/scheduling.js';

const H = 3600_000, D = 24 * H;

async function publishedShift(ctx, { capacity, start = null, end = null, title = 'Shift' } = {}) {
  const admin = (await ctx.store.scan('Person', { filter: { op: '=', left: 'role', right: { val: 'admin' } } }))[0];
  const actor = admin ?? (await makeUser(ctx, { role: 'admin' }));
  const base = start ? new Date(start) : new Date(Date.now() + 10 * D);
  const endD = end ? new Date(end) : new Date(base.getTime() + 3 * H);
  const event = await createEvent(ctx, actor.personId ?? actor, {
    title: `Event ${title}`, startAt: base.toISOString(), endAt: endD.toISOString(),
  });
  const shift = (await createShift(ctx, actor.personId ?? actor, event.eventId, {
    title, startAt: base.toISOString(), endAt: endD.toISOString(), capacity,
  })).shift;
  await setEventStatus(ctx, actor.personId ?? actor, event.eventId, 'published');
  return shift;
}

describe('no overbooking under concurrency (FR-502)', () => {
  let ctx;
  beforeEach(async () => {
    ({ ctx } = await makeTestContext());
    await makeUser(ctx, { role: 'admin' });
  });

  it('two simultaneous signups for one slot: exactly one confirmed, one waitlisted', async () => {
    const shift = await publishedShift(ctx, { capacity: 1, title: 'One Slot' });
    const [u1, u2] = [
      await makeUser(ctx, { first: 'One', email: 'one@example.invalid' }),
      await makeUser(ctx, { first: 'Two', email: 'two@example.invalid' }),
    ];
    const results = await Promise.all([
      signupForShift(ctx, { personId: u1.personId, shiftId: shift.shiftId }),
      signupForShift(ctx, { personId: u2.personId, shiftId: shift.shiftId }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['confirmed', 'waitlisted']);
    const fresh = await ctx.store.get('Shift', { shiftId: shift.shiftId });
    expect(fresh.confirmedCount).toBe(1);
  });

  it('five simultaneous signups for two slots: exactly two confirmed', async () => {
    const shift = await publishedShift(ctx, { capacity: 2, title: 'Two Slots' });
    const users = [];
    for (let i = 0; i < 5; i++) users.push(await makeUser(ctx, { first: `V${i}`, email: `v${i}@example.invalid` }));
    const results = await Promise.all(users.map((u) => signupForShift(ctx, { personId: u.personId, shiftId: shift.shiftId })));
    expect(results.filter((r) => r.status === 'confirmed')).toHaveLength(2);
    expect(results.filter((r) => r.status === 'waitlisted')).toHaveLength(3);
    const fresh = await ctx.store.get('Shift', { shiftId: shift.shiftId });
    expect(fresh.confirmedCount).toBe(2);
  });

  it('the same person racing themselves cannot double-signup', async () => {
    const shift = await publishedShift(ctx, { capacity: 5, title: 'Race Self' });
    const u = await makeUser(ctx, { first: 'Me', last: 'Me', email: 'me@example.invalid' });
    const outcomes = await Promise.allSettled([
      signupForShift(ctx, { personId: u.personId, shiftId: shift.shiftId }),
      signupForShift(ctx, { personId: u.personId, shiftId: shift.shiftId }),
    ]);
    const ok = outcomes.filter((o) => o.status === 'fulfilled');
    const failed = outcomes.filter((o) => o.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0].reason).toBeInstanceOf(Conflict);
    expect(failed[0].reason.code).toBe('already_signed_up');
    const live = await ctx.store.query('Signup', { pk: shift.shiftId });
    expect(live.filter((s) => s.personId === u.personId)).toHaveLength(1);
  });

  it('two simultaneous cancellations promote exactly two distinct volunteers', async () => {
    const shift = await publishedShift(ctx, { capacity: 2, title: 'Promotions' });
    const users = [];
    for (const n of ['a', 'b', 'c', 'd']) users.push(await makeUser(ctx, { first: n, email: `${n}@example.invalid` }));
    const [a, b, c, d] = users;
    await signupForShift(ctx, { personId: a.personId, shiftId: shift.shiftId });
    await signupForShift(ctx, { personId: b.personId, shiftId: shift.shiftId });
    await signupForShift(ctx, { personId: c.personId, shiftId: shift.shiftId }); // waitlisted
    await signupForShift(ctx, { personId: d.personId, shiftId: shift.shiftId }); // waitlisted

    await Promise.all([
      cancelSignup(ctx, { shiftId: shift.shiftId, personId: a.personId }),
      cancelSignup(ctx, { shiftId: shift.shiftId, personId: b.personId }),
    ]);

    const live = await ctx.store.query('Signup', { pk: shift.shiftId });
    expect(live.filter((s) => s.status === 'confirmed').map((s) => s.personId).sort()).toEqual([c.personId, d.personId].sort());
    expect(live.filter((s) => s.status === 'waitlisted')).toHaveLength(0);
    const fresh = await ctx.store.get('Shift', { shiftId: shift.shiftId });
    expect(fresh.confirmedCount).toBe(2); // -2 +2 promotions
  });
});

describe('double-booking prevention (FR-504)', () => {
  let ctx, admin, u;
  beforeEach(async () => {
    ({ ctx } = await makeTestContext());
    admin = await makeUser(ctx, { role: 'admin' });
    u = await makeUser(ctx, { first: 'Over', last: 'Lap', email: 'over@example.invalid' });
  });

  it('rejects a signup that overlaps a confirmed one; adjacent and disjoint are fine', async () => {
    const day = Date.now() + 7 * D;
    const mk = (name, fromH, toH) =>
      publishedShift(ctx, {
        capacity: 5, title: name,
        start: new Date(day + fromH * H).toISOString(), end: new Date(day + toH * H).toISOString(),
      });
    const morning = await mk('Morning', 10, 12);
    const overlapping = await mk('Overlapping', 11, 13);
    const adjacent = await mk('Adjacent', 12, 14);
    const evening = await mk('Evening', 18, 20);

    await signupForShift(ctx, { personId: u.personId, shiftId: morning.shiftId });

    await expect(hasOverlap(ctx.store, u.personId, overlapping.startAt, overlapping.endAt)).resolves.toBe(true);
    let err = null;
    try { await signupForShift(ctx, { personId: u.personId, shiftId: overlapping.shiftId }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Conflict);
    expect(err.code).toBe('overlapping_shift');

    // Half-open intervals: touching at the boundary is allowed.
    await signupForShift(ctx, { personId: u.personId, shiftId: adjacent.shiftId });
    await signupForShift(ctx, { personId: u.personId, shiftId: evening.shiftId });

    // Waitlisted signups must not block other signups.
    const full = await publishedShift(ctx, { capacity: 1, title: 'Full', start: new Date(day + 30 * H).toISOString(), end: new Date(day + 32 * H).toISOString() });
    const other = await makeUser(ctx, { first: 'Oth', last: 'Er', email: 'other@example.invalid' });
    await signupForShift(ctx, { personId: other.personId, shiftId: full.shiftId });
    const third = await makeUser(ctx, { first: 'Thi', last: 'Rd', email: 'third@example.invalid' });
    const wl = await signupForShift(ctx, { personId: third.personId, shiftId: full.shiftId });
    expect(wl.status).toBe('waitlisted');
    await signupForShift(ctx, { personId: third.personId, shiftId: evening.shiftId }); // no overlap conflict
  });

  it('after canceling, the overlapping slot becomes available', async () => {
    const day = Date.now() + 7 * D;
    const morning = await publishedShift(ctx, { capacity: 5, title: 'M', start: new Date(day + 10 * H).toISOString(), end: new Date(day + 12 * H).toISOString() });
    const overlapping = await publishedShift(ctx, { capacity: 5, title: 'O', start: new Date(day + 11 * H).toISOString(), end: new Date(day + 13 * H).toISOString() });
    await signupForShift(ctx, { personId: u.personId, shiftId: morning.shiftId });
    await cancelSignup(ctx, { shiftId: morning.shiftId, personId: u.personId });
    const res = await signupForShift(ctx, { personId: u.personId, shiftId: overlapping.shiftId });
    expect(res.status).toBe('confirmed');
  });
});

describe('catalog guards & assignment (FR-401, FR-601/602)', () => {
  let ctx, admin;
  beforeEach(async () => {
    ({ ctx } = await makeTestContext());
    admin = await makeUser(ctx, { role: 'admin' });
  });

  it('capacity cannot drop below the confirmed headcount', async () => {
    const shift = await publishedShift(ctx, { capacity: 3, title: 'Floor' });
    const u1 = await makeUser(ctx, { email: 'floor1@example.invalid' });
    const u2 = await makeUser(ctx, { email: 'floor2@example.invalid' });
    await signupForShift(ctx, { personId: u1.personId, shiftId: shift.shiftId });
    await signupForShift(ctx, { personId: u2.personId, shiftId: shift.shiftId });

    const tooLow = await updateShift(ctx, admin.personId, shift.shiftId, { capacity: 1 });
    expect(tooLow.ok).toBe(false);
    expect(tooLow.error).toBe('capacity_below_confirmed');

    const ok = await updateShift(ctx, admin.personId, shift.shiftId, { capacity: 2 });
    expect(ok.ok ?? true).toBe(true);
    const fresh = await ctx.store.get('Shift', { shiftId: shift.shiftId });
    expect(fresh.capacity).toBe(2);
  });

  it('assignment fills a full shift only with an explicit override, audited with the reason', async () => {
    const shift = await publishedShift(ctx, { capacity: 1, title: 'Full Room' });
    const occupant = await makeUser(ctx, { email: 'occupant@example.invalid' });
    const late = await makeUser(ctx, { email: 'late@example.invalid' });
    await signupForShift(ctx, { personId: occupant.personId, shiftId: shift.shiftId });

    // Plain assignment to a full shift falls back to the waitlist.
    const wl = await assignVolunteer(ctx, { actorId: admin.personId, shiftId: shift.shiftId, personId: late.personId });
    expect(wl.status).toBe('waitlisted');

    // Override adds them over capacity with the reason recorded.
    const late2 = await makeUser(ctx, { email: 'late2@example.invalid' });
    const res = await assignVolunteer(ctx, {
      actorId: admin.personId, shiftId: shift.shiftId, personId: late2.personId,
      overrideCapacity: true, reason: 'needed for setup',
    });
    expect(res.status).toBe('confirmed');
    const fresh = await ctx.store.get('Shift', { shiftId: shift.shiftId });
    expect(fresh.confirmedCount).toBe(2);
    const signup = await ctx.store.get('Signup', { shiftId: shift.shiftId, personId: late2.personId });
    expect(signup.assignedBy).toBe(admin.personId);
    const audits = (await ctx.store.scan('AuditEvent')).filter((a) => a.action === 'volunteer_assigned');
    expect(audits.some((a) => JSON.parse(a.after ?? '{}').capacityReason === 'needed for setup')).toBe(true);
  });
});
