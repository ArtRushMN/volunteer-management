// Check-in, check-out, no-show, and hours (FR-801–804, FR-806).
//
// Hours math (REQUIREMENTS §5, ARCHITECTURE §6.1/§13):
// - Checking in commits actualHours (default = scheduledHours) and updates
//   the HourTotals rollups in the SAME transaction.
// - Checking out adjusts actualHours to the recorded value and applies the
//   delta to the rollups atomically. Hours are never recomputed from
//   scratch; rollups change only by atomic ADD.
// - Rollup period is calendar month ('2026-03'); quarters/years are sums of
//   their months so FR-1001 groupings and FR-1003 quarter display need only
//   bounded key reads, never scans (decision record).

import { monthPeriod, hoursBetween, fmtDateTime } from '../lib/dates.js';
import { getPerson } from './people.js';
import { recordAudit } from './audit.js';
import { Conflict } from './scheduling.js';

export async function rosterForShift(store, shiftId) {
  const signups = (await store.query('Signup', { pk: shiftId })).filter((s) => s.status !== 'cancelled');
  const people = new Map();
  for (const s of signups) {
    const p = await getPerson(store, s.personId);
    if (p) people.set(s.personId, p);
  }
  const rows = signups.map((s) => {
    const p = people.get(s.personId);
    return {
      signup: s,
      person: p ?? { personId: s.personId, firstName: '[deleted]', lastName: '', email: '' },
      name: p ? `${p.firstName} ${p.lastName}` : '[deleted volunteer]',
      displayStatus: displayStatus(s),
    };
  });
  // Sorted by check-in status (FR-801): checked-in first, then confirmed,
  // then waitlisted, then no-show.
  const order = { checked_in: 0, confirmed: 1, waitlisted: 2, no_show: 3, completed: 4 };
  rows.sort((a, b) => (order[a.displayStatus] ?? 9) - (order[b.displayStatus] ?? 9) || a.name.localeCompare(b.name));
  return rows;
}

export function displayStatus(s) {
  if (s.status === 'no_show') return 'no_show';
  if (s.status === 'waitlisted') return 'waitlisted';
  if (s.checkedInAt && s.checkedOutAt) return 'completed';
  if (s.checkedInAt) return 'checked_in';
  return s.status; // confirmed
}

function rollupOps(period, event, hoursDelta) {
  // Atomic ADD to person and event rollups; item is created on first add.
  return [
    {
      type: 'update', table: 'HourTotals', key: { period, subjectId: `person:${event.personId}` },
      spec: { set: { period, subjectId: `person:${event.personId}`, updatedAt: new Date().toISOString() }, add: { hours: hoursDelta } },
    },
    {
      type: 'update', table: 'HourTotals', key: { period, subjectId: `event:${event.eventId}` },
      spec: { set: { period, subjectId: `event:${event.eventId}`, updatedAt: new Date().toISOString() }, add: { hours: hoursDelta } },
    },
  ];
}

/** FR-804: hours default to scheduled hours. */
export async function checkIn(ctx, { actorId, shiftId, personId, idempotencyKey, actualHours = null, method = 'admin' }) {
  const { store } = ctx;
  const shift = await store.get('Shift', { shiftId });
  if (!shift) throw new Conflict('shift_not_found');
  const signup = await store.get('Signup', { shiftId, personId });
  if (!signup || signup.status !== 'confirmed') {
    throw new Conflict('not_signed_up'); // waitlisted must be promoted/assigned first
  }
  if (signup.checkedInAt) {
    return { ok: true, already: true, checkedInAt: signup.checkedInAt, actualHours: signup.actualHours };
  }
  // FR-806: check-ins are replay-safe. A replayed idempotency key returns
  // the stored outcome instead of re-running the transaction.
  if (idempotencyKey) {
    const marker = { idempotencyKey, action: 'check_in', shiftId, personId, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() };
    try {
      await store.put('Idempotency', marker, { op: 'not_exists', attr: 'idempotencyKey' });
    } catch (e) {
      if (e.name === 'ConditionalCheckFailedException') {
        const prior = await store.get('Idempotency', { idempotencyKey });
        return prior?.result ?? { ok: true, replayed: true };
      }
      throw e;
    }
  }

  const scheduled = hoursBetween(shift.startAt, shift.endAt);
  const hours = actualHours != null && actualHours !== '' ? Number(actualHours) : scheduled;
  const period = monthPeriod(shift.startAt);
  const now = new Date().toISOString();

  await store.transactWrite([
    {
      type: 'update', table: 'Signup', key: { shiftId, personId },
      spec: {
        set: {
          status: 'confirmed',
          checkedInAt: now,
          checkinMethod: method,
          actualHours: round2(hours),
          updatedAt: now,
        },
      },
      condition: { op: 'and', parts: [{ op: 'exists', attr: 'shiftId' }, { op: 'not_exists', attr: 'checkedInAt' }] },
    },
    ...rollupOps(period, { personId, eventId: signup.eventId }, round2(hours)),
  ]);

  if (idempotencyKey) {
    await store.update('Idempotency', { idempotencyKey }, { set: { result: { ok: true, hours: round2(hours) } } });
  }
  await recordAudit(store, {
    actorId, action: 'volunteer_checked_in', targetType: 'Signup', targetId: `${shiftId}:${personId}`,
    after: { hours: round2(hours), method },
  });
  return { ok: true, hours: round2(hours) };
}

/** FR-804: check out and record actual hours; rollups take the delta. */
export async function checkOut(ctx, { actorId, shiftId, personId, idempotencyKey, actualHours = null }) {
  const { store } = ctx;
  const shift = await store.get('Shift', { shiftId });
  if (!shift) throw new Conflict('shift_not_found');
  const signup = await store.get('Signup', { shiftId, personId });
  if (!signup || !signup.checkedInAt) throw new Conflict('not_checked_in');
  if (signup.checkedOutAt && actualHours == null) {
    return { ok: true, already: true, checkedOutAt: signup.checkedOutAt, actualHours: signup.actualHours };
  }

  const scheduled = hoursBetween(shift.startAt, shift.endAt);
  const oldHours = signup.actualHours ?? 0;
  const hours = round2(actualHours != null && actualHours !== '' ? Number(actualHours) : signup.actualHours ?? scheduled);
  const period = monthPeriod(shift.startAt);
  const now = new Date().toISOString();

  if (idempotencyKey) {
    try {
      await store.put(
        'Idempotency',
        { idempotencyKey, action: 'check_out', shiftId, personId, createdAt: now, expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() },
        { op: 'not_exists', attr: 'idempotencyKey' },
      );
    } catch (e) {
      if (e.name === 'ConditionalCheckFailedException') {
        const prior = await store.get('Idempotency', { idempotencyKey });
        return prior?.result ?? { ok: true, replayed: true };
      }
      throw e;
    }
  }

  await store.transactWrite([
    {
      type: 'update', table: 'Signup', key: { shiftId, personId },
      spec: { set: { status: 'completed', checkedOutAt: now, actualHours: hours, updatedAt: now } },
      condition: { op: '=', left: 'status', right: { val: 'confirmed' } },
    },
    ...rollupOps(period, { personId, eventId: signup.eventId }, round2(hours - oldHours)),
  ]);

  if (idempotencyKey) {
    await store.update('Idempotency', { idempotencyKey }, { set: { result: { ok: true, hours } } });
  }
  await recordAudit(store, {
    actorId, action: 'volunteer_checked_out', targetType: 'Signup', targetId: `${shiftId}:${personId}`,
    before: { actualHours: oldHours }, after: { actualHours: hours },
  });
  return { ok: true, hours };
}

export async function markNoShow(ctx, { actorId, shiftId, personId }) {
  const { store } = ctx;
  const signup = await store.get('Signup', { shiftId, personId });
  if (!signup || (signup.status !== 'confirmed' && signup.status !== 'waitlisted')) throw new Conflict('not_signed_up');
  // No-show does not free capacity (the person still took the slot); the
  // atomic confirmedCount is untouched and hours are never committed.
  await store.update(
    'Signup',
    { shiftId, personId },
    { set: { status: 'no_show', noShowAt: new Date().toISOString(), updatedAt: new Date().toISOString() } },
  );
  await recordAudit(store, { actorId, action: 'marked_no_show', targetType: 'Signup', targetId: `${shiftId}:${personId}` });
  return { ok: true };
}

export async function undoCheckIn(ctx, { actorId, shiftId, personId }) {
  const { store } = ctx;
  const shift = await store.get('Shift', { shiftId });
  const signup = await store.get('Signup', { shiftId, personId });
  if (!signup || !signup.checkedInAt) throw new Conflict('not_checked_in');
  const period = monthPeriod(shift.startAt);
  const committed = signup.actualHours ?? 0;
  await store.transactWrite([
    {
      type: 'update', table: 'Signup', key: { shiftId, personId },
      spec: { set: { status: 'confirmed', updatedAt: new Date().toISOString() }, remove: ['checkedInAt', 'checkedOutAt', 'actualHours', 'checkinMethod'] },
      condition: { op: 'exists', attr: 'checkedInAt' },
    },
    ...rollupOps(period, { personId, eventId: signup.eventId }, -round2(committed)),
  ]);
  await recordAudit(store, { actorId, action: 'check_in_undone', targetType: 'Signup', targetId: `${shiftId}:${personId}` });
  return { ok: true };
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Rebuild-from-source safety net (ARCHITECTURE §13): recompute HourTotals
 * from raw signups so a rollup bug is fixable rather than fatal.
 */
export async function rebuildHourRollups(ctx) {
  const { store } = ctx;
  const totals = new Map();
  const signups = await store.scan('Signup');
  for (const s of signups) {
    if (s.actualHours == null || !s.checkedInAt) continue;
    const period = monthPeriod(s.shiftStartAt);
    for (const subj of [`person:${s.personId}`, `event:${s.eventId}`]) {
      const k = `${period}|${subj}`;
      totals.set(k, (totals.get(k) ?? 0) + s.actualHours);
    }
  }
  const existing = await store.scan('HourTotals');
  for (const row of existing) await store.del('HourTotals', { period: row.period, subjectId: row.subjectId });
  for (const [k, hours] of totals) {
    const [period, subjectId] = k.split('|');
    await store.put('HourTotals', { period, subjectId, hours: round2(hours), updatedAt: new Date().toISOString() });
  }
  await recordAudit(store, { actorId: 'system', action: 'hour_rollups_rebuilt', targetType: 'HourTotals', targetId: 'all', after: { rows: totals.size } });
  return { rows: totals.size };
}
