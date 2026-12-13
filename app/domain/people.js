// People: intake, email verification, approval, roles, contact changes
// (FR-101–104, FR-201–202, FR-1101). Permission matrix in REQUIREMENTS §4.

import { ulid } from '../lib/ids.js';
import { normalizeEmail, normalizePhone } from './normalize.js';
import { enqueueEmail, getTemplate, renderTemplate, buildOutboxEmail } from './notifications.js';
import { recordAudit } from './audit.js';
import { sha256 } from '../lib/config.js';
import { randomBytes } from 'node:crypto';

export async function getPersonByEmail(store, email) {
  const norm = normalizeEmail(email);
  if (!norm) return null;
  const lookup = await store.get('EmailLookup', { emailKey: norm });
  if (!lookup) return null;
  return store.get('Person', { personId: lookup.personId });
}

export async function getPerson(store, personId) {
  return store.get('Person', { personId });
}

export async function listPeople(store, { role, status, q } = {}) {
  let items = await store.scan('Person');
  if (role) items = items.filter((p) => p.role === role);
  if (status) items = items.filter((p) => p.status === status);
  if (q) {
    const needle = String(q).trim().toLowerCase();
    if (needle) {
      items = items.filter(
        (p) =>
          `${p.firstName} ${p.lastName}`.toLowerCase().includes(needle) ||
          (p.email ?? '').toLowerCase().includes(needle) ||
          (p.phone ?? '').includes(needle),
      );
    }
  }
  return items.sort((a, b) => `${a.lastName} ${a.firstName}`.localeCompare(`${b.lastName} ${b.firstName}`));
}

/**
 * FR-101/102/103 — public application. Creates a `pending` Person with
 * consent timestamp and source, enqueues the double-opt-in email.
 * Returns { ok, duplicate } — callers render the same message either way so
 * the form cannot enumerate people.
 */
export async function createApplicant(store, form, baseUrl) {
  const email = normalizeEmail(form.email);
  if (!email) return { ok: false, error: 'invalid_email' };
  const phone = form.phone ? normalizePhone(form.phone) : null;
  if (form.phone && !phone) return { ok: false, error: 'invalid_phone' };

  const existing = await getPersonByEmail(store, email);
  if (existing) {
    if (existing.status === 'pending' && !existing.emailVerifiedAt) {
      await sendVerificationEmail(store, existing, baseUrl);
    }
    return { ok: true, duplicate: true, personId: existing.personId };
  }

  const personId = ulid();
  const now = new Date().toISOString();
  const person = {
    personId,
    firstName: form.firstName.trim(),
    lastName: form.lastName.trim(),
    email,
    emailKey: email,
    phone,
    emailVerifiedAt: null,
    emailOptIn: true, // account reminders email; reminders honor STOP-style prefs (FR-702)
    smsOptIn: Boolean(form.smsOptIn), // FR-103: separate explicit unchecked checkbox
    smsOptInAt: form.smsOptIn ? now : null,
    status: 'pending',
    role: 'volunteer',
    consentAt: now,
    source: form.source ?? null, // attribution only, never authorization (§10.1)
    ref: form.ref ?? null,
    interestsText: form.interests?.trim() || null,
    createdAt: now,
    updatedAt: now,
  };

  await store.transactWrite([
    { type: 'put', table: 'Person', item: person, condition: { op: 'not_exists', attr: 'personId' } },
    {
      type: 'put', table: 'EmailLookup', item: { emailKey: email, personId, createdAt: now },
      condition: { op: 'not_exists', attr: 'emailKey' },
    },
  ]);

  await sendVerificationEmail(store, person, baseUrl);
  await recordAudit(store, { actorId: 'visitor', action: 'applicant_created', targetType: 'Person', targetId: personId });
  return { ok: true, personId };
}

export async function sendVerificationEmail(store, person, baseUrl) {
  const token = randomBytes(32).toString('hex');
  const now = Date.now();
  await store.put('VerifyToken', {
    tokenHash: sha256(token),
    personId: person.personId,
    kind: 'verify_email',
    email: person.email,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 24 * 3600 * 1000).toISOString(),
  });
  const tpl = await getTemplate(store, 'verify_email');
  const rendered = renderTemplate(tpl, {
    first_name: person.firstName,
    org_name: 'ArtRush MN',
    verify_url: `${baseUrl}/verify-email?token=${token}`,
  });
  await store.put(
    'Outbox',
    buildOutboxEmail({
      purpose: 'verify_email', businessId: `${person.personId}:${token.slice(0, 10)}`,
      toEmail: person.email, toPersonId: person.personId, ...rendered,
    }),
    { op: 'not_exists', attr: 'dedupeKey' },
  );
}

/**
 * Consume a single-use verification token. Kinds:
 *  verify_email  → set emailVerifiedAt (FR-102)
 *  email_change  → swap contact after new address confirmed (FR-202)
 *  phone_change  → apply pending phone (FR-202; confirmed via account email
 *                  in Phase 1 while SMS is disabled — decision record)
 */
export async function consumeVerifyToken(store, tokenRaw) {
  const rec = await store.get('VerifyToken', { tokenHash: sha256(String(tokenRaw ?? '')) });
  if (!rec) return { ok: false, error: 'invalid_token' };
  if (new Date(rec.expiresAt).getTime() < Date.now()) return { ok: false, error: 'expired' };
  const person = await getPerson(store, rec.personId);
  if (!person) return { ok: false, error: 'invalid_token' };
  await store.del('VerifyToken', { tokenHash: rec.tokenHash }); // single-use

  if (rec.kind === 'verify_email') {
    await store.update('Person', { personId: person.personId }, {
      set: { emailVerifiedAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
    });
    await recordAudit(store, { actorId: 'visitor', action: 'email_verified', targetType: 'Person', targetId: person.personId });
    return { ok: true, kind: 'verify_email', personId: person.personId };
  }
  if (rec.kind === 'email_change') {
    const now = new Date().toISOString();
    await store.transactWrite([
      { type: 'delete', table: 'EmailLookup', key: { emailKey: person.emailKey }, condition: { op: 'exists', attr: 'emailKey' } },
      { type: 'put', table: 'EmailLookup', item: { emailKey: rec.email, personId: person.personId, createdAt: now }, condition: { op: 'not_exists', attr: 'emailKey' } },
      {
        type: 'update', table: 'Person', key: { personId: person.personId },
        spec: { set: { email: rec.email, emailKey: rec.email, emailVerifiedAt: now, updatedAt: now } },
      },
    ]);
    await recordAudit(store, { actorId: person.personId, action: 'email_changed', targetType: 'Person', targetId: person.personId });
    return { ok: true, kind: 'email_change', personId: person.personId };
  }
  if (rec.kind === 'phone_change') {
    await store.update('Person', { personId: person.personId }, {
      set: { phone: rec.phone, pendingPhone: null, updatedAt: new Date().toISOString() },
    });
    await recordAudit(store, { actorId: person.personId, action: 'phone_changed', targetType: 'Person', targetId: person.personId });
    return { ok: true, kind: 'phone_change', personId: person.personId };
  }
  return { ok: false, error: 'invalid_token' };
}

/** FR-104 — approve: pending -> active + VolunteerProfile + welcome email
 * with a single-use sign-in link. */
export async function approvePerson(ctx, actorId, personId, baseUrl) {
  const { store } = ctx;
  const person = await getPerson(store, personId);
  if (!person) return { ok: false, error: 'not_found' };
  if (person.status !== 'pending') return { ok: false, error: 'not_pending' };
  if (!person.emailVerifiedAt) return { ok: false, error: 'email_unverified' }; // FR-102 gate

  const now = new Date().toISOString();
  const token = randomBytes(32).toString('hex');
  const profile = {
    personId,
    skills: [],
    interests: (person.interestsText ?? '').split(/[,;]/).map((s) => s.trim()).filter(Boolean),
    bio: '',
    preferredLocations: [],
    joinedAt: now,
    lastActiveAt: now,
    hourGoal: null,
  };

  const tpl = await getTemplate(store, 'welcome');
  const rendered = renderTemplate(tpl, {
    first_name: person.firstName,
    org_name: 'ArtRush MN',
    signin_url: `${baseUrl}/signin/consume?token=${token}`,
  });

  await store.transactWrite([
    {
      type: 'update', table: 'Person', key: { personId },
      spec: { set: { status: 'active', updatedAt: now } },
      condition: { op: '=', left: 'status', right: { val: 'pending' } },
    },
    { type: 'put', table: 'VolunteerProfile', item: profile },
    {
      type: 'put', table: 'SignInToken',
      item: { tokenHash: sha256(token), personId, purpose: 'welcome', createdAt: now, expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString() },
    },
    {
      type: 'put', table: 'Outbox',
      item: buildOutboxEmail({ purpose: 'welcome', businessId: personId, toEmail: person.email, toPersonId: person.personId, ...rendered }),
      condition: { op: 'not_exists', attr: 'dedupeKey' },
    },
  ]);

  await recordAudit(store, { actorId, action: 'applicant_approved', targetType: 'Person', targetId: personId, after: { status: 'active' } });
  return { ok: true };
}

/** FR-104 — reject with a reason. */
export async function rejectPerson(ctx, actorId, personId, rejectReason) {
  const { store } = ctx;
  const person = await getPerson(store, personId);
  if (!person) return { ok: false, error: 'not_found' };
  if (person.status !== 'pending') return { ok: false, error: 'not_pending' };
  const now = new Date().toISOString();
  await store.update('Person', { personId }, { set: { status: 'inactive', updatedAt: now } });
  await store.put('Note', {
    personId, noteId: ulid(), authorId: actorId,
    body: `Application rejected: ${rejectReason || '(no reason given)'}`,
    createdAt: now,
  });
  const tpl = await getTemplate(store, 'rejected');
  const rendered = renderTemplate(tpl, { first_name: person.firstName, org_name: 'ArtRush MN' });
  await store.put(
    'Outbox',
    buildOutboxEmail({ purpose: 'rejected', businessId: personId, toEmail: person.email, toPersonId: person.personId, ...rendered }),
    { op: 'not_exists', attr: 'dedupeKey' },
  );
  await recordAudit(store, { actorId, action: 'applicant_rejected', targetType: 'Person', targetId: personId, after: { reason: rejectReason ?? null } });
  return { ok: true };
}

/** FR-104 — defer (stay pending, record why). */
export async function deferPerson(ctx, actorId, personId) {
  const { store } = ctx;
  const person = await getPerson(store, personId);
  if (!person) return { ok: false, error: 'not_found' };
  await store.update('Person', { personId }, { set: { deferredAt: new Date().toISOString(), updatedAt: new Date().toISOString() } });
  await recordAudit(store, { actorId, action: 'applicant_deferred', targetType: 'Person', targetId: personId });
  return { ok: true };
}

/** FR-1101 — role changes (admin). */
export async function setRole(ctx, actorId, personId, role) {
  const { store } = ctx;
  const person = await getPerson(store, personId);
  if (!person) return { ok: false, error: 'not_found' };
  if (!['volunteer', 'coordinator', 'admin'].includes(role)) return { ok: false, error: 'bad_role' };
  const before = person.role;
  await store.update('Person', { personId }, { set: { role, updatedAt: new Date().toISOString() } });
  await recordAudit(store, { actorId, action: 'role_changed', targetType: 'Person', targetId: personId, before: { role: before }, after: { role } });
  return { ok: true };
}

/** Admin status changes; blocking also revokes sessions (§6). */
export async function setStatus(ctx, actorId, personId, status) {
  const { store } = ctx;
  const person = await getPerson(store, personId);
  if (!person) return { ok: false, error: 'not_found' };
  if (!['active', 'paused', 'inactive', 'blocked'].includes(status)) return { ok: false, error: 'bad_status' };
  await store.update('Person', { personId }, { set: { status, updatedAt: new Date().toISOString() } });
  if (status === 'blocked' || status === 'inactive') {
    await forceSignOut(ctx, actorId, personId, { silent: true });
  }
  await recordAudit(store, {
    actorId, action: 'status_changed', targetType: 'Person', targetId: personId,
    before: { status: person.status }, after: { status },
  });
  return { ok: true };
}

/** FR-201 — self-service edits. Name is immediate; phone changes re-verify
 * first (FR-202). Email change is a separate verified flow. */
export async function updateOwnProfile(ctx, personId, form, baseUrl) {
  const { store } = ctx;
  const person = await getPerson(store, personId);
  if (!person) return { ok: false, error: 'not_found' };
  const now = new Date().toISOString();

  const set = { updatedAt: now };
  if (form.firstName?.trim()) set.firstName = form.firstName.trim();
  if (form.lastName?.trim()) set.lastName = form.lastName.trim();
  if (Object.keys(set).length > 1) {
    await store.update('Person', { personId }, { set });
  }

  let pendingPhone = false;
  if (form.phone !== undefined) {
    const phone = form.phone ? normalizePhone(form.phone) : null;
    if (form.phone && !phone) return { ok: false, error: 'invalid_phone' };
    if (phone && phone !== person.phone && phone !== person.pendingPhone) {
      await requestPhoneChange(store, person, phone, baseUrl);
      pendingPhone = true;
    } else if (!phone && person.phone) {
      await store.update('Person', { personId }, { set: { phone: null, updatedAt: now } });
      await recordAudit(store, { actorId: personId, action: 'phone_cleared', targetType: 'Person', targetId: personId });
    }
  }
  await recordAudit(store, { actorId: personId, action: 'profile_updated', targetType: 'Person', targetId: personId });
  return { ok: true, pendingPhone };
}

/**
 * FR-202 — phone changes need re-verification. SMS is disabled in Phase 1,
 * so the confirmation link goes to the account's verified email (decision
 * record); the new number applies once confirmed.
 */
async function requestPhoneChange(store, person, newPhone, baseUrl) {
  const token = randomBytes(32).toString('hex');
  const now = Date.now();
  await store.update('Person', { personId: person.personId }, { set: { pendingPhone: newPhone, updatedAt: new Date().toISOString() } });
  await store.put('VerifyToken', {
    tokenHash: sha256(token), personId: person.personId, kind: 'phone_change',
    phone: newPhone, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 24 * 3600 * 1000).toISOString(),
  });
  const tpl = await getTemplate(store, 'verify_email');
  const rendered = renderTemplate(tpl, {
    first_name: person.firstName, org_name: 'ArtRush MN',
    verify_url: `${baseUrl}/verify-email?token=${token}`,
  });
  await store.put(
    'Outbox',
    buildOutboxEmail({ purpose: 'phone_change', businessId: `${person.personId}:${token.slice(0, 10)}`, toEmail: person.email, toPersonId: person.personId, ...rendered }),
    { op: 'not_exists', attr: 'dedupeKey' },
  );
}

/** FR-202 — start an email change: verification email goes to the new address. */
export async function requestEmailChange(store, personId, newEmail, baseUrl) {
  const email = normalizeEmail(newEmail);
  if (!email) return { ok: false, error: 'invalid_email' };
  const person = await getPerson(store, personId);
  if (!person) return { ok: false, error: 'not_found' };
  const clash = await getPersonByEmail(store, email);
  if (clash && clash.personId !== personId) return { ok: false, error: 'email_taken' };
  await sendEmailChangeToken(store, person, email, baseUrl);
  return { ok: true };
}

async function sendEmailChangeToken(store, person, email, baseUrl) {
  const token = randomBytes(32).toString('hex');
  const now = Date.now();
  await store.put('VerifyToken', {
    tokenHash: sha256(token), personId: person.personId, kind: 'email_change',
    email, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 24 * 3600 * 1000).toISOString(),
  });
  const tpl = await getTemplate(store, 'verify_email');
  const rendered = renderTemplate(tpl, {
    first_name: person.firstName, org_name: 'ArtRush MN',
    verify_url: `${baseUrl}/verify-email?token=${token}`,
  });
  await store.put(
    'Outbox',
    buildOutboxEmail({ purpose: 'email_change', businessId: `${person.personId}:${token.slice(0, 10)}`, toEmail: email, toPersonId: person.personId, ...rendered }),
    { op: 'not_exists', attr: 'dedupeKey' },
  );
}

/** §6 — admin force-sign-out: delete all sessions. */
export async function forceSignOut(ctx, actorId, personId, { silent = false } = {}) {
  const { store } = ctx;
  const sessions = await store.query('Session', { index: 'personSessions', pk: personId });
  for (const s of sessions) await store.del('Session', { sessionHash: s.sessionHash });
  if (!silent) {
    await recordAudit(store, { actorId, action: 'force_signout', targetType: 'Person', targetId: personId, after: { sessions: sessions.length } });
  }
  return { ok: true, count: sessions.length };
}

/** FR-704 — STOP/START/HELP from SMS webhooks (works even while outbound
 * SMS is disabled; the STOP itself never needs the outbound channel). */
export async function handleSmsKeyword(ctx, fromPhone, keyword) {
  const { store } = ctx;
  const norm = normalizePhone(fromPhone);
  if (!norm) return { ok: true, matched: false };
  const people = await store.scan('Person', { filter: { op: '=', left: 'phone', right: { val: norm } } });
  if (people.length === 0) return { ok: true, matched: false };
  const now = new Date().toISOString();
  for (const p of people) {
    if (keyword === 'STOP') {
      await store.update('Person', { personId: p.personId }, { set: { smsOptIn: false, smsOptInAt: now, updatedAt: now } });
      await recordAudit(store, { actorId: 'system:sms-inbound', action: 'sms_opt_out', targetType: 'Person', targetId: p.personId });
      await store.put('MessageLog', { personId: p.personId, channelStamp: `sms#${now}`, channel: 'sms', status: 'opted_out', error: 'STOP', createdAt: now });
    } else if (keyword === 'START') {
      await store.update('Person', { personId: p.personId }, { set: { smsOptIn: true, smsOptInAt: now, updatedAt: now } });
      await recordAudit(store, { actorId: 'system:sms-inbound', action: 'sms_opt_in', targetType: 'Person', targetId: p.personId });
    } else if (keyword === 'HELP') {
      await store.put('MessageLog', { personId: p.personId, channelStamp: `sms#${now}`, channel: 'sms', status: 'received', error: 'HELP', createdAt: now });
    }
  }
  return { ok: true, matched: true };
}

/** Mark a contact invalid on bounce/complaint and notify an admin (§10.2). */
export async function markEmailInvalid(ctx, email, detail) {
  const { store } = ctx;
  const person = await getPersonByEmail(store, email);
  if (!person) return { ok: true, matched: false };
  await store.update('Person', { personId: person.personId }, { set: { emailInvalid: true, emailInvalidAt: new Date().toISOString(), updatedAt: new Date().toISOString() } });
  await recordAudit(store, { actorId: 'system:bounce', action: 'email_invalid', targetType: 'Person', targetId: person.personId, after: { detail } });
  const admins = await store.scan('Person', { filter: { op: '=', left: 'role', right: { val: 'admin' } } });
  for (const a of admins) {
    await enqueueEmail(store, {
      purpose: 'bounce_alert', businessId: `${person.personId}:${detail}:${Date.now()}`,
      toEmail: a.email, toPersonId: a.personId,
      template: 'bounce_alert',
      vars: { email, detail },
    });
  }
  return { ok: true, matched: true };
}
