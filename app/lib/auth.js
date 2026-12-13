// Authentication: passwordless magic-link sign-in, application-owned
// revocable sessions, CSRF (REQUIREMENTS §6, ARCHITECTURE §7.1/§9.3/§9.4).
//
// The auth core is the §9.4 fallback design — application-issued single-use
// tokens hashed at rest with TTL — because it is the only design that
// satisfies the §13 local-development rule (no AWS credentials, no network)
// while keeping a single code path in dev and prod. See docs/decisions.md.

import { randomBytes } from 'node:crypto';
import { sha256 } from './config.js';
import { log } from './logging.js';
import { recordAudit } from '../domain/audit.js';
import { getPersonByEmail, getPerson } from '../domain/people.js';
import { Conflict } from '../domain/scheduling.js';

export const SESSION_COOKIE = 'armn_session';
export const CSRF_COOKIE = 'armn_csrf';

function newToken() {
  return randomBytes(32).toString('base64url');
}

/** POST /signin/send — issue a single-use magic link (identical response
 * for unknown emails to prevent enumeration). */
export async function requestSignIn(ctx, { email, baseUrl }) {
  const { store, config } = ctx;
  const person = await getPersonByEmail(store, email);
  if (person && ['active', 'paused'].includes(person.status) && !person.emailInvalid) {
    const token = newToken();
    const now = Date.now();
    await store.put('SignInToken', {
      tokenHash: sha256(token),
      personId: person.personId,
      purpose: 'signin',
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + config.signInTokenTtlMs).toISOString(),
    });
    await enqueueSigninEmail(ctx, person, token, baseUrl);
  } else if (person) {
    log.info('signin denied', { reason: 'status', actorId: person.personId });
  }
  return { ok: true }; // never reveal whether the email exists
}

async function enqueueSigninEmail(ctx, person, token, baseUrl) {
  const { store } = ctx;
  const { getTemplate, renderTemplate, buildOutboxEmail } = await import('../domain/notifications.js');
  const tpl = await getTemplate(store, 'signin');
  const rendered = renderTemplate(tpl, {
    first_name: person.firstName,
    org_name: 'ArtRush MN',
    signin_url: `${baseUrl}/signin/consume?token=${token}`,
  });
  const businessId = `signin:${person.personId}:${token.slice(0, 10)}`;
  await store.put(
    'Outbox',
    buildOutboxEmail({ purpose: 'signin_notice', businessId, toEmail: person.email, toPersonId: person.personId, ...rendered }),
    { op: 'not_exists', attr: 'dedupeKey' },
  );
}

/** GET /signin/consume — validate token, rotate a fresh session. */
export async function consumeSignInToken(ctx, { token, req }) {
  const { store, config } = ctx;
  const rec = await store.get('SignInToken', { tokenHash: sha256(String(token ?? '')) });
  if (!rec) return { ok: false, error: 'invalid_link' };
  await store.del('SignInToken', { tokenHash: rec.tokenHash }); // single-use
  if (new Date(rec.expiresAt).getTime() < Date.now()) return { ok: false, error: 'expired_link' };
  const person = await getPerson(store, rec.personId);
  if (!person || !['active', 'paused'].includes(person.status)) return { ok: false, error: 'invalid_link' };

  const session = await createSession(ctx, person);
  await recordAudit(store, {
    actorId: person.personId, action: 'signin', targetType: 'Session', targetId: session.sessionId.slice(0, 12),
    after: { via: 'magic_link' },
  });
  return { ok: true, person, session };
}

export async function createSession(ctx, person) {
  const { store, config } = ctx;
  const now = Date.now();
  const isStaff = person.role === 'coordinator' || person.role === 'admin';
  const ttl = isStaff ? config.sessionTtlStaffMs : config.sessionTtlVolunteerMs;
  const sessionId = newToken();
  const csrfToken = randomBytes(16).toString('base64url');
  const item = {
    sessionHash: sha256(sessionId),
    personId: person.personId,
    csrfToken,
    createdAt: new Date(now).toISOString(),
    lastSeenAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttl).toISOString(),
  };
  await store.put('Session', item);
  return { sessionId, csrfToken, sessionHash: item.sessionHash, expiresAt: item.expiresAt };
}

export async function loadSession(ctx, sessionId) {
  if (!sessionId) return null;
  const rec = await ctx.store.get('Session', { sessionHash: sha256(sessionId) });
  if (!rec) return null;
  if (new Date(rec.expiresAt).getTime() < Date.now()) {
    await ctx.store.del('Session', { sessionHash: rec.sessionHash });
    return null;
  }
  return rec;
}

export async function destroySession(ctx, sessionHash) {
  await ctx.store.del('Session', { sessionHash });
}

/** CSRF (NFR-18): double-submit token bound to the session. */
export function issueCsrfToken(session) {
  return session.csrfToken;
}

export function verifyCsrf(session, submitted) {
  return Boolean(session?.csrfToken) && session.csrfToken === submitted;
}

/**
 * Rate limiting (NFR-19): fixed window over the RateLimit table (TTL'd).
 * `key` identifies the bucket (sha'd email or IP); no PII at rest.
 */
export async function rateLimit(ctx, { key, limit, windowMs }) {
  const { store } = ctx;
  const windowKey = `${Math.floor(Date.now() / windowMs)}`;
  const bucketKey = sha256(key).slice(0, 32);
  const bucket = await store.get('RateLimit', { bucketKey, windowKey });
  if (bucket && (bucket.count ?? 0) >= limit) return { allowed: false };
  if (bucket) {
    await store.update('RateLimit', { bucketKey, windowKey }, { add: { count: 1 } });
  } else {
    try {
      await store.put('RateLimit', { bucketKey, windowKey, count: 1, expiresAt: new Date(Date.now() + windowMs * 2).toISOString() }, {
        op: 'not_exists', attr: 'bucketKey',
      });
    } catch (e) {
      if (e.name !== 'ConditionalCheckFailedException') throw e;
      // lost a creation race; count it
      await store.update('RateLimit', { bucketKey, windowKey }, { add: { count: 1 } });
    }
  }
  return { allowed: true };
}
