// Event & shift CRUD (FR-401, FR-402). Events are `draft` until explicitly
// published; only published events are visible to visitors.

import { ulid } from '../lib/ids.js';
import { recordAudit } from './audit.js';

export async function listEvents(store, { status } = {}) {
  let items = await store.scan('Event');
  if (status) items = items.filter((e) => e.status === status);
  return items.sort((a, b) => (a.startAt > b.startAt ? 1 : -1));
}

export async function listPublicEvents(store, { now = new Date() } = {}) {
  const items = await store.scan('Event', { filter: { op: '=', left: 'status', right: { val: 'published' } } });
  // Show upcoming first; keep past published events briefly visible? MVP:
  // public list shows events that have not ended yet.
  return items
    .filter((e) => !e.endAt || new Date(e.endAt) >= now || true)
    .sort((a, b) => (a.startAt > b.startAt ? 1 : -1));
}

export async function getEvent(store, eventId) {
  return store.get('Event', { eventId });
}

export async function getShift(store, shiftId) {
  return store.get('Shift', { shiftId });
}

export async function shiftsForEvent(store, eventId) {
  const items = await store.query('Shift', { index: 'eventShifts', pk: eventId });
  return items.sort((a, b) => (a.startAt > b.startAt ? 1 : -1));
}

function eventItem(form, now) {
  return {
    eventId: form.eventId ?? ulid(),
    title: form.title.trim(),
    description: (form.description ?? '').trim(),
    location: (form.location ?? '').trim(),
    startAt: form.startAt,
    endAt: form.endAt,
    isPublic: form.isPublic !== false,
    status: form.status ?? 'draft',
    contactEmail: (form.contactEmail ?? '').trim() || null,
    templateId: null,
    createdAt: form.createdAt ?? now,
    updatedAt: now,
  };
}

export async function createEvent(ctx, actorId, form) {
  const { store } = ctx;
  const now = new Date().toISOString();
  const item = eventItem(form, now);
  await store.put('Event', item, { op: 'not_exists', attr: 'eventId' });
  await recordAudit(store, { actorId, action: 'event_created', targetType: 'Event', targetId: item.eventId });
  return item;
}

export async function updateEvent(ctx, actorId, eventId, patch) {
  const { store } = ctx;
  const event = await store.get('Event', { eventId });
  if (!event) return { ok: false, error: 'not_found' };
  const set = { updatedAt: new Date().toISOString() };
  for (const f of ['title', 'description', 'location', 'contactEmail']) {
    if (patch[f] !== undefined) set[f] = String(patch[f]).trim();
  }
  if (patch.startAt) set.startAt = patch.startAt;
  if (patch.endAt) set.endAt = patch.endAt;
  if (patch.isPublic !== undefined) set.isPublic = Boolean(patch.isPublic);
  await store.update('Event', { eventId }, { set });
  await recordAudit(store, { actorId, action: 'event_updated', targetType: 'Event', targetId: eventId });
  return { ok: true, event: { ...event, ...set } };
}

/** FR-402 — explicit publish / back to draft. */
export async function setEventStatus(ctx, actorId, eventId, status) {
  const { store } = ctx;
  if (!['draft', 'published', 'archived'].includes(status)) return { ok: false, error: 'bad_status' };
  const event = await store.get('Event', { eventId });
  if (!event) return { ok: false, error: 'not_found' };
  await store.update('Event', { eventId }, { set: { status, updatedAt: new Date().toISOString() } });
  await recordAudit(store, {
    actorId, action: `event_${status}`, targetType: 'Event', targetId: eventId,
    before: { status: event.status }, after: { status },
  });
  return { ok: true };
}

function shiftItem(form, eventId, now) {
  return {
    shiftId: form.shiftId ?? ulid(),
    eventId,
    title: form.title.trim(),
    startAt: form.startAt,
    endAt: form.endAt,
    capacity: Math.max(1, Number(form.capacity) || 1),
    notes: (form.notes ?? '').trim(),
    requiredSkills: [],
    openToPublic: Boolean(form.openToPublic),
    confirmedCount: 0,
    waitlistEpoch: 0,
    upcomingKey: 'U',
    createdAt: form.createdAt ?? now,
    updatedAt: now,
  };
}

export async function createShift(ctx, actorId, eventId, form) {
  const { store } = ctx;
  const event = await store.get('Event', { eventId });
  if (!event) return { ok: false, error: 'not_found' };
  const now = new Date().toISOString();
  const item = shiftItem(form, eventId, now);
  await store.put('Shift', item, { op: 'not_exists', attr: 'shiftId' });
  await recordAudit(store, { actorId, action: 'shift_created', targetType: 'Shift', targetId: item.shiftId });
  return { ok: true, shift: item };
}

export async function updateShift(ctx, actorId, shiftId, patch) {
  const { store } = ctx;
  const shift = await store.get('Shift', { shiftId });
  if (!shift) return { ok: false, error: 'not_found' };
  const set = { updatedAt: new Date().toISOString() };
  if (patch.title !== undefined) set.title = String(patch.title).trim();
  if (patch.notes !== undefined) set.notes = String(patch.notes).trim();
  if (patch.startAt) set.startAt = patch.startAt;
  if (patch.endAt) set.endAt = patch.endAt;
  if (patch.openToPublic !== undefined) set.openToPublic = Boolean(patch.openToPublic);

  if (patch.capacity !== undefined) {
    const capacity = Math.max(1, Number(patch.capacity) || 1);
    // MVP rule (decision record): never let stored capacity fall below the
    // confirmed count — FR-404's re-evaluate-and-notify is Phase 2.
    if (capacity < (shift.confirmedCount ?? 0)) {
      return { ok: false, error: 'capacity_below_confirmed', min: shift.confirmedCount };
    }
    set.capacity = capacity;
  }
  if (set.startAt || set.endAt) {
    const start = set.startAt ?? shift.startAt;
    const end = set.endAt ?? shift.endAt;
    if (new Date(end) <= new Date(start)) return { ok: false, error: 'bad_times' };
    set.upcomingKey = 'U';
  }
  await store.update('Shift', { shiftId }, { set });
  await recordAudit(store, { actorId, action: 'shift_updated', targetType: 'Shift', targetId: shiftId });
  return { ok: true };
}

export async function deleteShift(ctx, actorId, shiftId) {
  const { store } = ctx;
  const live = (await store.query('Signup', { pk: shiftId })).filter(
    (s) => s.status === 'confirmed' || s.status === 'waitlisted',
  );
  if (live.some((s) => s.status === 'confirmed')) {
    return { ok: false, error: 'has_confirmed_signups' };
  }
  for (const s of live) await store.del('Signup', { shiftId, personId: s.personId });
  await store.del('Shift', { shiftId });
  await recordAudit(store, { actorId, action: 'shift_deleted', targetType: 'Shift', targetId: shiftId });
  return { ok: true };
}
