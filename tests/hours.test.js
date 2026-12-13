// Hours & dates (FR-801–806, FR-1001): DST correctness (§11 — America/
// Chicago), rollup math (ADD-only, never recompute), idempotent check-ins,
// checkout deltas, undo, and the rebuild-from-source safety net.

import { describe, it, expect, beforeEach } from 'vitest';
import { makeTestContext, makeUser } from './helpers.js';
import {
  hoursBetween, monthPeriod, quarterPeriod, localFormToUtcIso, fmtDateTime, currentQuarterPeriod,
} from '../app/lib/dates.js';
import { hoursThisQuarter, monthsForPeriod, hoursForSubject, periodsInRange } from '../app/domain/reporting.js';
import { checkIn, checkOut, markNoShow, undoCheckIn, rebuildHourRollups, displayStatus } from '../app/domain/attendance.js';
import { createEvent, createShift, setEventStatus } from '../app/domain/catalog.js';
import { signupForShift } from '../app/domain/scheduling.js';

const H = 3600_000, D = 24 * H;

describe('DST & zone math (§11)', () => {
  it('spring-forward wall times convert to 1 real hour apart', () => {
    // 2025-03-09 in America/Chicago: 2 a.m. springs forward to 3 a.m.
    const before = localFormToUtcIso('2025-03-09T01:00'); // 07:00Z (CST, UTC-6)
    const after = localFormToUtcIso('2025-03-09T03:00'); // 08:00Z (CDT, UTC-5)
    expect(before).toMatch(/^2025-03-09T07:00:00/);
    expect(after).toMatch(/^2025-03-09T08:00:00/);
    expect(hoursBetween(before, after)).toBe(1);
  });

  it('fall-back wall times convert to 3.5 real hours apart', () => {
    // 2025-11-02: 2 a.m. falls back to 1 a.m.; wall clock 00:30 → 03:00 is 3.5 h
    const before = localFormToUtcIso('2025-11-02T00:30'); // CDT (UTC-5)
    const after = localFormToUtcIso('2025-11-02T03:00'); // CST (UTC-6)
    expect(hoursBetween(before, after)).toBe(3.5);
  });

  it('a shift spanning the fall-back transition commits real elapsed hours', async () => {
    // 2025-11-02 01:00 CDT → 03:00 CST is 3 real hours across 2 wall hours.
    const { ctx } = await makeTestContext();
    const admin = await makeUser(ctx, { role: 'admin' });
    const start = '2025-11-02T06:00:00.000Z';
    const end = '2025-11-02T09:00:00.000Z';
    const event = await createEvent(ctx, admin.personId, { title: 'Night Shift', startAt: start, endAt: end });
    const shift = (await createShift(ctx, admin.personId, event.eventId, { title: 'Overnight', startAt: start, endAt: end, capacity: 2 })).shift;
    await setEventStatus(ctx, admin.personId, event.eventId, 'published');
    const v = await makeUser(ctx, { email: 'owl@example.invalid' });
    await signupForShift(ctx, { personId: v.personId, shiftId: shift.shiftId });
    const r = await checkIn(ctx, { actorId: admin.personId, shiftId: shift.shiftId, personId: v.personId });
    expect(r.hours).toBe(3);
    expect(await hoursForSubject(ctx.store, `person:${v.personId}`, ['2025-11'])).toBe(3);
  });

  it('period buckets use the America/Chicago calendar, not UTC', () => {
    // 04:30Z on Apr 1 is 11:30 p.m. Mar 31 in Chicago.
    expect(monthPeriod('2025-04-01T04:30:00Z')).toBe('2025-03');
    expect(monthPeriod('2025-04-01T05:30:00Z')).toBe('2025-04');
    expect(quarterPeriod('2025-04-01T04:30:00Z')).toBe('2025-Q1');
    expect(currentQuarterPeriod(new Date())).toMatch(/^\d{4}-Q[1-4]$/);
  });

  it('displays UTC instants in America/Chicago', () => {
    expect(fmtDateTime('2025-07-04T17:00:00Z')).toMatch(/1[12]:00\s?(?:AM|PM)/); // noon CDT
  });
});

describe('rollup math (ARCHITECTURE §6.1)', () => {
  let ctx, admin;
  beforeEach(async () => {
    ({ ctx } = await makeTestContext());
    admin = await makeUser(ctx, { role: 'admin', email: 'admin@example.invalid' });
  });

  async function shiftWithVolunteer(name, { startOffsetH = 2, durH = 4, email } = {}) {
    const start = new Date(Date.now() + startOffsetH * H).toISOString();
    const end = new Date(Date.now() + (startOffsetH + durH) * H).toISOString();
    const event = await createEvent(ctx, admin.personId, { title: name, startAt: start, endAt: end });
    const shift = (await createShift(ctx, admin.personId, event.eventId, { title: name, startAt: start, endAt: end, capacity: 5 })).shift;
    await setEventStatus(ctx, admin.personId, event.eventId, 'published');
    const v = await makeUser(ctx, { email });
    await signupForShift(ctx, { personId: v.personId, shiftId: shift.shiftId });
    return { shift, v };
  }

  it('quarter totals are the sum of month buckets (only that quarter)', async () => {
    const q = currentQuarterPeriod(new Date());
    const months = monthsForPeriod(q);
    await ctx.store.put('HourTotals', { period: months[0], subjectId: 'person:X', hours: 1.5, updatedAt: new Date().toISOString() });
    await ctx.store.put('HourTotals', { period: months[1], subjectId: 'person:X', hours: 2.25, updatedAt: new Date().toISOString() });
    await ctx.store.put('HourTotals', { period: months[2], subjectId: 'person:X', hours: 3, updatedAt: new Date().toISOString() });
    // Adjacent quarter month must not count.
    const prev = await periodsInRange('2020-01', months[0]);
    const prevMonth = prev[prev.length - 2];
    await ctx.store.put('HourTotals', { period: prevMonth, subjectId: 'person:X', hours: 99, updatedAt: new Date().toISOString() });

    expect(await hoursForSubject(ctx.store, 'person:X', months)).toBe(6.75);
    expect(await hoursThisQuarter(ctx.store, 'X', new Date())).toBe(6.75);
  });

  it('check-in commits scheduled hours; checkout adjusts by the delta; undo removes', async () => {
    const { shift, v } = await shiftWithVolunteer('Desk', { email: 'desk@example.invalid', durH: 4 });
    const period = monthPeriod(shift.startAt);

    await checkIn(ctx, { actorId: admin.personId, shiftId: shift.shiftId, personId: v.personId });
    let row = await ctx.store.get('HourTotals', { period, subjectId: `person:${v.personId}` });
    expect(row.hours).toBe(4);
    expect((await ctx.store.get('HourTotals', { period, subjectId: `event:${(await ctx.store.get('Shift', { shiftId: shift.shiftId })).eventId}` })).hours).toBe(4);

    await checkOut(ctx, { actorId: admin.personId, shiftId: shift.shiftId, personId: v.personId, actualHours: 1.5 });
    row = await ctx.store.get('HourTotals', { period, subjectId: `person:${v.personId}` });
    expect(row.hours).toBe(1.5); // delta -2.5, not a recompute

    await undoCheckIn(ctx, { actorId: admin.personId, shiftId: shift.shiftId, personId: v.personId });
    const signup = await ctx.store.get('Signup', { shiftId: shift.shiftId, personId: v.personId });
    expect(signup.checkedInAt).toBeUndefined();
    expect(signup.actualHours).toBeUndefined();
    row = await ctx.store.get('HourTotals', { period, subjectId: `person:${v.personId}` });
    expect(row.hours).toBe(0);
    expect(displayStatus(signup)).toBe('confirmed');
  });

  it('no-show records no hours', async () => {
    const { shift, v } = await shiftWithVolunteer('Ghosted', { email: 'ghost@example.invalid' });
    await markNoShow(ctx, { actorId: admin.personId, shiftId: shift.shiftId, personId: v.personId });
    expect(await hoursThisQuarter(ctx.store, v.personId, new Date())).toBe(0);
  });

  it('a replayed idempotency key never re-runs the check-in transaction (FR-806)', async () => {
    const { shift, v } = await shiftWithVolunteer('Replay', { email: 'replay@example.invalid', durH: 4 });
    await checkIn(ctx, { actorId: admin.personId, shiftId: shift.shiftId, personId: v.personId, idempotencyKey: 'k-replay' });
    await checkIn(ctx, { actorId: admin.personId, shiftId: shift.shiftId, personId: v.personId, idempotencyKey: 'k-replay' });
    const period = monthPeriod(shift.startAt);
    const row = await ctx.store.get('HourTotals', { period, subjectId: `person:${v.personId}` });
    expect(row.hours).toBe(4); // once, not twice
    expect(await hoursThisQuarter(ctx.store, v.personId, new Date())).toBe(4);
  });

  it('a consumed idempotency key never re-executes the action even after an undo', async () => {
    const { shift, v } = await shiftWithVolunteer('UndoKey', { email: 'undokey@example.invalid', durH: 4 });
    const period = monthPeriod(shift.startAt);
    await checkIn(ctx, { actorId: admin.personId, shiftId: shift.shiftId, personId: v.personId, idempotencyKey: 'k-once' });
    await undoCheckIn(ctx, { actorId: admin.personId, shiftId: shift.shiftId, personId: v.personId });
    // Same key = same request already processed; it must not re-add hours.
    const replay = await checkIn(ctx, { actorId: admin.personId, shiftId: shift.shiftId, personId: v.personId, idempotencyKey: 'k-once' });
    expect(replay.replayed || replay.already || replay.ok).toBe(true);
    const row = await ctx.store.get('HourTotals', { period, subjectId: `person:${v.personId}` });
    expect(row.hours).toBe(0);
    // A fresh key can check in normally again.
    await checkIn(ctx, { actorId: admin.personId, shiftId: shift.shiftId, personId: v.personId, idempotencyKey: 'k-two' });
    expect((await ctx.store.get('HourTotals', { period, subjectId: `person:${v.personId}` })).hours).toBe(4);
  });

  it('rebuildHourRollups repairs a corrupted rollup from raw signups', async () => {
    const a = await shiftWithVolunteer('A', { email: 'a@example.invalid', durH: 4 });
    const b = await shiftWithVolunteer('B', { email: 'b@example.invalid', durH: 3, startOffsetH: 30 * 24 });
    await checkIn(ctx, { actorId: admin.personId, shiftId: a.shift.shiftId, personId: a.v.personId });
    await checkIn(ctx, { actorId: admin.personId, shiftId: b.shift.shiftId, personId: b.v.personId });

    // Corrupt A's month rollup.
    const periodA = monthPeriod(a.shift.startAt);
    await ctx.store.update('HourTotals', { period: periodA, subjectId: `person:${a.v.personId}` }, { set: { hours: 999 } });

    const { rows } = await rebuildHourRollups(ctx);
    expect(rows).toBeGreaterThan(0);
    expect((await ctx.store.get('HourTotals', { period: periodA, subjectId: `person:${a.v.personId}` })).hours).toBe(4);
    const periodB = monthPeriod(b.shift.startAt);
    expect((await ctx.store.get('HourTotals', { period: periodB, subjectId: `person:${b.v.personId}` })).hours).toBe(3);
  });
});
