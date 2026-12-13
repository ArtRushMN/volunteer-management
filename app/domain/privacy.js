// Privacy operations (FR-1201, FR-1202). This is the only module allowed to
// mutate PII destructively, and it always writes an AuditEvent alongside
// (ARCHITECTURE §5). Hard DELETE of a Person is prohibited: anonymize-in-
// place tombstones keep hour totals stable for historical grant reports
// (§6.3 — "must not be simplified later").

import { ulid } from '../lib/ids.js';
import { getPerson } from './people.js';
import { getEvent, getShift, shiftsForEvent } from './catalog.js';
import { recordAudit } from './audit.js';
import { fmtDateTime } from '../lib/dates.js';

/** FR-1201 — full data export for one person: profile, signups, hours,
 * messages, notes (+ availability, tags, consents, audit trail). */
export async function exportPersonData(store, personId) {
  const person = await getPerson(store, personId);
  if (!person) return null;
  const profile = await store.get('VolunteerProfile', { personId });
  const availability = await store.query('Availability', { pk: personId });
  const signups = (await store.scan('Signup', { filter: { op: '=', left: 'personId', right: { val: personId } } }))
    .map(s => ({ ...s, shift_start_display: fmtDateTime(s.shiftStartAt) }));
  const signupHistory = await store.query('SignupEvent', { index: 'personHistory', pk: personId });
  const hourRows = [];
  for (const s of signups) {
    if (s.actualHours == null) continue;
    hourRows.push({ period: s.shiftStartAt?.slice(0, 7), shiftId: s.shiftId, eventId: s.eventId, hours: s.actualHours });
  }
  const hourTotals = (await store.scan('HourTotals')).filter((r) => r.subjectId === `person:${personId}`);
  const messages = await store.query('MessageLog', { pk: personId });
  const notes = await store.query('Note', { pk: personId });
  const tags = await store.query('Tag', { pk: personId });
  const consents = await store.query('ConsentGrant', { pk: personId });
  // Audit trail about this person: direct targets and composite
  // `<shiftId>:<personId>` keys from signup/attendance actions.
  const audits = (await store.scan('AuditEvent')).filter((a) => {
    const t = String(a.targetId ?? '');
    return t === String(personId) || t.endsWith(`:${personId}`);
  });

  return {
    exportedAt: new Date().toISOString(),
    organization: 'ArtRush MN',
    person: {
      firstName: person.firstName,
      lastName: person.lastName,
      email: person.email,
      phone: person.phone,
      emailVerifiedAt: person.emailVerifiedAt ?? null,
      emailOptIn: person.emailOptIn ?? null,
      smsOptIn: person.smsOptIn ?? null,
      smsOptInAt: person.smsOptInAt ?? null,
      status: person.status,
      role: person.role,
      consentAt: person.consentAt ?? null,
      source: person.source ?? null,
      ref: person.ref ?? null,
      createdAt: person.createdAt,
      updatedAt: person.updatedAt,
      notes: person.notes ?? null,
    },
    profile: profile ?? null,
    availability,
    signups: signups.map((s) => ({
      shiftId: s.shiftId, eventId: s.eventId, status: s.status, createdAt: s.createdAt,
      scheduledHours: s.scheduledHours ?? null, actualHours: s.actualHours ?? null,
      checkedInAt: s.checkedInAt ?? null, checkedOutAt: s.checkedOutAt ?? null,
      shiftStart: s.shiftStartAt,
    })),
    signupHistory,
    hourTotals,
    messages: messages.map((m) => ({
      channel: m.channel, status: m.status, subject: m.subject ?? null,
      purpose: m.purpose ?? null, error: m.error ?? null, createdAt: m.createdAt,
    })),
    notes,
    tags,
    consents,
    audits: audits.map((a) => ({ action: a.action, actorId: a.actorId, createdAt: a.createdAt })),
  };
}

/**
 * FR-1202 / ARCHITECTURE §6.3 — the single supported deletion path.
 * Anonymize-in-place: Signups, hour rows, and rollups keep referencing the
 * tombstone personId so "hours this quarter" stays stable across time while
 * no PII remains. Hard DELETE is prohibited by test.
 */
export async function anonymizePerson(ctx, actorId, personId) {
  const { store } = ctx;
  const person = await getPerson(store, personId);
  if (!person) return { ok: false, error: 'not_found' };

  const now = new Date().toISOString();

  // 1. Clear the email-lookup row (before tombstoning the email itself).
  if (person.emailKey) {
    try {
      await store.del('EmailLookup', { emailKey: person.emailKey }, { op: 'exists', attr: 'emailKey' });
    } catch (e) {
      if (e.name !== 'ConditionalCheckFailedException') throw e;
    }
  }

  // 2. Tombstone the Person item.
  const before = { firstName: '***', lastName: '***', email: '***', phone: person.phone ? '***' : null };
  await store.update('Person', { personId }, {
    set: {
      firstName: '[deleted volunteer]',
      lastName: '',
      email: null,
      emailKey: null,
      phone: null,
      pendingPhone: null,
      emailVerifiedAt: null,
      smsOptIn: false,
      smsOptInAt: null,
      status: 'inactive',
      role: 'visitor',
      notes: null,
      source: null,
      ref: null,
      updatedAt: now,
      anonymizedAt: now,
    },
  });

  // 3. Clear profile, bio, notes.
  const profile = await store.get('VolunteerProfile', { personId });
  if (profile) {
    await store.update('VolunteerProfile', { personId }, {
      set: { skills: [], interests: [], bio: '', preferredLocations: [], updatedAt: now },
    });
  }
  const notes = await store.query('Note', { pk: personId });
  for (const n of notes) await store.update('Note', { personId, noteId: n.noteId }, { set: { body: '[removed on anonymization]' } });
  const tags = await store.query('Tag', { pk: personId });
  for (const t of tags) await store.del('Tag', { personId, tagName: t.tagName });
  const avail = await store.query('Availability', { pk: personId });
  for (const a of avail) await store.del('Availability', { personId, availId: a.availId });

  // 4. Revoke all sessions.
  const sessions = await store.query('Session', { index: 'personSessions', pk: personId });
  for (const s of sessions) await store.del('Session', { sessionHash: s.sessionHash });

  // 5. Audit (always, and last — it references the tombstone).
  await recordAudit(store, {
    actorId, action: 'person_anonymized', targetType: 'Person', targetId: personId,
    before, after: { firstName: '[deleted volunteer]', anonymizedAt: now },
  });
  return { ok: true };
}
