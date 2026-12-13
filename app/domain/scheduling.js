// Self-service signup, cancellation with atomic waitlist promotion, and
// coordinator assignment (FR-501–504, FR-601–602).
//
// Invariant enforcement follows ARCHITECTURE §6.1/§7.2/§7.3 exactly:
// - No overbooking: transactWrite with Signup put (attribute_not_exists) +
//   Shift ADD confirmedCount conditioned on confirmedCount < capacity +
//   Outbox put. Capacity condition failure => waitlisted.
// - No double-booking: overlap is pre-checked, then a version-checked
//   ScheduleGuard item makes the read-check-act race-safe (§17 risk row).
// - Single promotion: the promotion rides inside the cancellation
//   transaction, guarded by the shift's waitlistEpoch.

import { ulid } from '../lib/ids.js';
import { hoursBetween, overlaps, fmtDateTime } from '../lib/dates.js';
import { getPerson } from './people.js';
import { buildOutboxEmail, renderTemplate, getTemplate } from './notifications.js';
import { recordAudit } from './audit.js';

export class Conflict extends Error {
  constructor(code) {
    super(code);
    this.name = 'SignupConflict';
    this.code = code;
  }
}

function isActiveSignup(s) {
  return s && (s.status === 'confirmed' || s.status === 'waitlisted' || s.status === 'pending');
}

async function loadPublicShift(store, shiftId) {
  const shift = await store.get('Shift', { shiftId });
  if (!shift) throw new Conflict('shift_not_found');
  const event = await store.get('Event', { eventId: shift.eventId });
  if (!event || event.status !== 'published') throw new Conflict('event_not_published');
  return { shift, event };
}

/** FR-504 — would this shift overlap a confirmed signup for the person? */
export async function hasOverlap(store, personId, startIso, endIso) {
  const mine = await store.query('Signup', { index: 'personSignups', pk: personId });
  return mine.some(
    (s) =>
      (s.status === 'confirmed' || s.status === 'pending') &&
      s.shiftStartAt && s.shiftEndAt &&
      overlaps(startIso, endIso, s.shiftStartAt, s.shiftEndAt),
  );
}

function guardOp(personId, version) {
  // Make the read-check-act atomic against concurrent changes for this
  // person (FR-504 overlap races are not expressible as DB conditions).
  if (version === null) {
    return {
      type: 'put', table: 'ScheduleGuard',
      item: { personId, kind: 'v', version: 1, updatedAt: new Date().toISOString() },
      condition: { op: 'not_exists', attr: 'personId' },
    };
  }
  return {
    type: 'update', table: 'ScheduleGuard', key: { personId, kind: 'v' },
    spec: { set: { version: version + 1, updatedAt: new Date().toISOString() } },
    condition: { op: '=', left: 'version', right: { val: version } },
  };
}

async function readGuardVersion(store, personId) {
  const g = await store.get('ScheduleGuard', { personId, kind: 'v' });
  return g ? g.version : null;
}

function signupFields({ personId, shift, event, status, assignedBy = null }) {
  const now = new Date().toISOString();
  return {
    shiftId: shift.shiftId,
    personId,
    eventId: event.eventId,
    shiftStartAt: shift.startAt,
    shiftEndAt: shift.endAt,
    status,
    createdAt: now,
    updatedAt: now,
    scheduledHours: hoursBetween(shift.startAt, shift.endAt),
    assignedBy,
  };
}

async function emailParts(store, templateName, { person, event, shift }) {
  const tpl = await getTemplate(store, templateName);
  return renderTemplate(tpl, {
    first_name: person.firstName,
    org_name: 'ArtRush MN',
    event_title: event.title,
    shift_title: shift.title,
    shift_start: fmtDateTime(shift.startAt),
  });
}

/**
 * FR-501/502/504 — one-click signup. Confirms if capacity, else waitlists.
 * Also used for coordinator assignment (FR-601) with assignedBy set and
 * optional capacity override (reason audited).
 */
export async function signupForShift(ctx, { personId, shiftId, actorId = personId, assignedBy = null, overrideCapacity = false, capacityReason = null }) {
  const { store } = ctx;

  for (let attempt = 0; attempt < 4; attempt++) {
    const { shift, event } = await loadPublicShift(store, shiftId);
    const person = await getPerson(store, personId);
    if (!person || person.status !== 'active') throw new Conflict('person_not_active');
    const existing = await store.get('Signup', { shiftId, personId });
    if (isActiveSignup(existing)) throw new Conflict('already_signed_up');

    if (await hasOverlap(store, personId, shift.startAt, shift.endAt)) throw new Conflict('overlapping_shift');

    const version = await readGuardVersion(store, personId);
    const signupId = ulid();
    const purpose = assignedBy ? 'assigned' : 'signup_confirm';
    const email = await emailParts(store, purpose, { person, event, shift });

    const shiftCondition = overrideCapacity
      ? { op: 'exists', attr: 'shiftId' } // coordinator override (reason audited)
      : { op: 'and', parts: [{ op: 'exists', attr: 'shiftId' }, { op: '<', left: 'confirmedCount', right: 'capacity' }] };

    try {
      // Attempt confirmed. 4 items: signup, shift, outbox, guard.
      await store.transactWrite([
        {
          type: 'put', table: 'Signup',
          item: { ...signupFields({ personId, shift, event, status: 'confirmed', assignedBy }), signupId },
          condition: { op: 'not_exists', attr: 'shiftId' },
        },
        {
          type: 'update', table: 'Shift', key: { shiftId },
          spec: { add: { confirmedCount: 1 }, set: { updatedAt: new Date().toISOString() } },
          condition: shiftCondition,
        },
        {
          type: 'put', table: 'Outbox',
          item: buildOutboxEmail({ purpose, businessId: signupId, toEmail: person.email, toPersonId: personId, ...email }),
          condition: { op: 'not_exists', attr: 'dedupeKey' },
        },
        guardOp(personId, version),
      ]);
      await recordAudit(store, {
        actorId, action: assignedBy ? 'volunteer_assigned' : 'signup_created',
        targetType: 'Signup', targetId: `${shiftId}:${personId}`,
        after: { status: 'confirmed', overrideCapacity: Boolean(overrideCapacity), capacityReason },
      });
      return { ok: true, status: 'confirmed' };
    } catch (e) {
      if (e.name !== 'TransactionCanceledException') throw e;
      const reasons = e.CancellationReasons ?? [];
      if (reasons[3]?.code === 'ConditionalCheckFailed') continue; // guard race => retry
      if (reasons[0]?.code === 'ConditionalCheckFailed') throw new Conflict('already_signed_up');
      if (reasons[1]?.code === 'ConditionalCheckFailed') {
        // Full => waitlist. 3 items: signup, outbox, guard.
        const waitTpl = await getTemplate(store, 'waitlist_add');
        const rendered = renderTemplate(waitTpl, {
          first_name: person.firstName, org_name: 'ArtRush MN',
          event_title: event.title, shift_title: shift.title, shift_start: fmtDateTime(shift.startAt),
        });
        try {
          await store.transactWrite([
            {
              type: 'put', table: 'Signup',
              item: { ...signupFields({ personId, shift, event, status: 'waitlisted', assignedBy }), signupId },
              condition: { op: 'not_exists', attr: 'shiftId' },
            },
            {
              type: 'put', table: 'Outbox',
              item: buildOutboxEmail({ purpose: 'waitlist_add', businessId: signupId, toEmail: person.email, toPersonId: personId, ...rendered }),
              condition: { op: 'not_exists', attr: 'dedupeKey' },
            },
            guardOp(personId, version),
          ]);
          await recordAudit(store, { actorId, action: 'waitlist_join', targetType: 'Signup', targetId: `${shiftId}:${personId}` });
          return { ok: true, status: 'waitlisted' };
        } catch (e2) {
          if (e2.name === 'TransactionCanceledException') continue; // retry whole flow
          throw e2;
        }
      }
      throw e;
    }
  }
  throw new Conflict('concurrent_change_retry_again');
}

/**
 * FR-502/503 — cancel own signup. If the canceling signup was confirmed,
 * the next waitlisted volunteer (FIFO by createdAt) is promoted inside the
 * same transaction, guarded by waitlistEpoch so concurrent cancels promote
 * exactly one volunteer total (ARCHITECTURE §7.3).
 */
export async function cancelSignup(ctx, { shiftId, personId, actorId = personId }) {
  const { store } = ctx;

  if (!actorId) actorId = personId;

  if (!ctx) throw new Error('ctx required');
  if (!shiftId || !personId) throw new Conflict('not_signed_up');

  const initialShift = await store.get('Shift', { shiftId });
  if (!initialShift) throw new Conflict('shift_not_found');

  for (let attempt = 0; attempt < 3; attempt++) {
    const shift = attempt === 0 ? initialShift : ((await store.get('Shift', { shiftId })) ?? initialShift);
    const signup = await store.get('Signup', { shiftId, personId });
    if (!isActiveSignup(signup)) throw new Conflict('not_signed_up');

    if (signup.status === 'waitlisted') {
      const ack = await cancelAckOutbox(ctx, signup, shift);
      try {
        await store.transactWrite([
          { type: 'delete', table: 'Signup', key: { shiftId, personId }, condition: { op: '=', left: 'status', right: { val: 'waitlisted' } } },
          ack,
        ]);
      } catch (e) {
        if (e.name === 'TransactionCanceledException') throw new Conflict('not_signed_up');
        throw e;
      }
      await writeSignupEvent(store, signup);
      await recordAudit(store, { actorId, action: 'waitlist_cancel', targetType: 'Signup', targetId: `${shiftId}:${personId}` });
      return { ok: true, promotedPersonId: null };
    }

    // confirmed => possible promotion
    const epoch = shift.waitlistEpoch ?? 0;
    const next = await firstWaitlisted(store, shiftId);
    const event = await store.get('Event', { eventId: shift.eventId });

    const deleteOp = { type: 'delete', table: 'Signup', key: { shiftId, personId }, condition: { op: '=', left: 'status', right: { val: 'confirmed' } } };
    const ops = [deleteOp];

    if (next) {
      // 4 items total: delete, shift-epoch, promote, outbox.
      ops.push({
        type: 'update', table: 'Shift', key: { shiftId },
        spec: { set: { waitlistEpoch: epoch + 1, updatedAt: new Date().toISOString() } }, // -1 +1 = net 0
        condition: { op: '=', left: 'waitlistEpoch', right: { val: epoch } },
      });
      ops.push({
        type: 'update', table: 'Signup', key: { shiftId, personId: next.personId },
        spec: { set: { status: 'confirmed', updatedAt: new Date().toISOString() } },
        condition: { op: '=', left: 'status', right: { val: 'waitlisted' } },
      });
      const promoted = await getPerson(store, next.personId);
      const email = await emailParts(store, 'waitlist_promote', { person: promoted, event, shift });
      ops.push({
        type: 'put', table: 'Outbox',
        item: buildOutboxEmail({ purpose: 'waitlist_promote', businessId: `${shiftId}:${next.personId}`, toEmail: promoted.email, toPersonId: next.personId, ...email }),
        condition: { op: 'not_exists', attr: 'dedupeKey' },
      });
    } else {
      ops.push({
        type: 'update', table: 'Shift', key: { shiftId },
        spec: { sub: { confirmedCount: 1 }, set: { updatedAt: new Date().toISOString() } },
        condition: { op: 'exists', attr: 'shiftId' },
      });
      ops.push(await cancelAckOutbox(ctx, signup, shift));
    }

    try {
      await store.transactWrite(ops);
      if (next) {
        // The txn is at DynamoDB's 4-item ceiling; the cancel ack for the
        // person who left is post-commit (deduped via not_exists).
        try {
          const ack = await cancelAckOutbox(ctx, signup, shift);
          await store.put('Outbox', ack.item, ack.condition);
        } catch { /* duplicate ack or transient store error: non-critical */ }
      }
      await writeSignupEvent(store, signup);
      await recordAudit(store, {
        actorId, action: 'signup_cancelled', targetType: 'Signup', targetId: `${shiftId}:${personId}`,
        after: { promoted: next?.personId ?? null },
      });
      return { ok: true, promotedPersonId: next?.personId ?? null };
    } catch (e) {
      if (e.name === 'TransactionCanceledException') {
        const reasons = e.CancellationReasons ?? [];
        if (reasons[0]?.code === 'ConditionalCheckFailed') throw new Conflict('not_signed_up');
        if (next && (reasons[1]?.code === 'ConditionalCheckFailed' || reasons[2]?.code === 'ConditionalCheckFailed')) {
          continue; // epoch advanced under us: re-read and retry
        }
      }
      throw e;
    }
  }
  throw new Conflict('concurrent_change_retry_again');
}

async function cancelAckOutbox(ctx, signup, shift) {
  const { store } = ctx;
  const person = await getPerson(store, signup.personId);
  const event = await store.get('Event', { eventId: shift.eventId });
  const email = await emailParts(store, 'signup_cancel', { person, event, shift });
  return {
    type: 'put', table: 'Outbox',
    item: buildOutboxEmail({ purpose: 'signup_cancel', businessId: `${shift.shiftId}:${signup.personId}`, toEmail: person.email, toPersonId: person.personId, ...email }),
    condition: { op: 'not_exists', attr: 'dedupeKey' },
  };
}

/** FIFO waitlist: earliest createdAt first; signupId (monotonic ULID)
 * breaks same-millisecond ties in true arrival order. */
export async function firstWaitlisted(store, shiftId) {
  const all = await store.query('Signup', { pk: shiftId });
  return all
    .filter((s) => s.status === 'waitlisted')
    .sort((a, b) =>
      a.createdAt !== b.createdAt ? (a.createdAt < b.createdAt ? -1 : 1) : (a.signupId < b.signupId ? -1 : 1),
    )[0] ?? null;
}

async function writeSignupEvent(store, signup) {
  const now = new Date().toISOString();
  try {
    await store.put('SignupEvent', {
      shiftId: signup.shiftId,
      personEvent: `${signup.personId}#${now}`,
      personId: signup.personId,
      eventId: signup.eventId,
      status: 'cancelled',
      at: now,
      snapshot: JSON.stringify({ status: signup.status, createdAt: signup.createdAt }),
    });
  } catch {
    // history write is best-effort; reconciler + PITR cover gaps (§6.2 note)
  }
}

/** Coordinator assignment (FR-601): capacity override allowed with reason. */
export async function assignVolunteer(ctx, { actorId, shiftId, personId, overrideCapacity, reason }) {
  return signupForShift(ctx, {
    personId, shiftId, actorId,
    assignedBy: actorId,
    overrideCapacity: Boolean(overrideCapacity),
    capacityReason: reason ?? null,
  });
}

/** Safety net (ARCHITECTURE §7.3): promote waitlisted volunteers for shifts
 * that have open capacity, epoch-guarded so concurrent runs don't double. */
export async function reconcileShift(ctx, shiftId) {
  const { store } = ctx;
  let shift = await store.get('Shift', { shiftId });
  if (!shift) return { promoted: 0 };
  let confirmed = (await store.query('Signup', { pk: shiftId })).filter((s) => s.status === 'confirmed').length;
  let promoted = 0;
  while (confirmed + promoted < (shift.capacity ?? 0)) {
    const next = await firstWaitlisted(store, shiftId);
    if (!next) break;
    const epoch = shift.waitlistEpoch ?? 0;
    try {
      const person = await getPerson(store, next.personId);
      const event = await store.get('Event', { eventId: shift.eventId });
      const email = await emailParts(store, 'waitlist_promote', { person, event, shift });
      await store.transactWrite([
        {
          type: 'update', table: 'Shift', key: { shiftId },
          spec: { set: { waitlistEpoch: epoch + 1 }, add: { confirmedCount: 1 } },
          condition: { op: '=', left: 'waitlistEpoch', right: { val: epoch } },
        },
        {
          type: 'update', table: 'Signup', key: { shiftId, personId: next.personId },
          spec: { set: { status: 'confirmed', updatedAt: new Date().toISOString() } },
          condition: { op: '=', left: 'status', right: { val: 'waitlisted' } },
        },
        {
          type: 'put', table: 'Outbox',
          item: buildOutboxEmail({ purpose: 'waitlist_promote', businessId: `${shiftId}:${next.personId}:rec`, toEmail: person.email, toPersonId: person.personId, ...email }),
          condition: { op: 'not_exists', attr: 'dedupeKey' },
        },
      ]);
      promoted++;
      shift = (await store.get('Shift', { shiftId })) ?? shift;
      await recordAudit(store, { actorId: 'system', action: 'waitlist_promoted_reconciler', targetType: 'Shift', targetId: shiftId });
    } catch (e) {
      if (e.name === 'TransactionCanceledException') break;
      throw e;
    }
  }
  return { promoted };
}

/** Reconciler entry: every shift that starts in the next N days or ended
 * recently gets a waitlist check. */
export async function reconcileAllWaitlists(ctx, { now = new Date(), withinDays = 30 } = {}) {
  const { store } = ctx;
  const startIso = now.toISOString();
  const endIso = new Date(now.getTime() + withinDays * 86400_000).toISOString();
  const shifts = await store.query('Shift', { index: 'upcoming', pk: 'U', skGte: startIso, skLt: endIso });
  let total = 0;
  for (const shift of shifts) {
    const open = (shift.capacity ?? 0) > (shift.confirmedCount ?? 0);
    if (!open) continue;
    const { promoted } = await reconcileShift(ctx, shift.shiftId);
    total += promoted;
  }
  return { shiftsChecked: shifts.length, promoted: total };
}
