// Test helpers: a fresh in-memory app per test, users with live sessions,
// and cookie/CSRF plumbing for supertest.

import { createStore } from '../app/store/local.js';
import { loadConfig, setFlag } from '../app/lib/config.js';
import { buildApp } from '../app/server.js';
import { createStubEmailAdapter } from '../app/adapters/stubEmail.js';
import { createStubSmsAdapter } from '../app/adapters/stubSms.js';
import { createSession } from '../app/lib/auth.js';
import { ulid } from '../app/lib/ids.js';

export async function makeTestContext(overrides = {}) {
  const store = createStore({ dir: ':memory:' });
  const config = loadConfig({
    NODE_ENV: 'test',
    SECURE_COOKIES: 'false',
    DATA_DIR: ':memory:',
    JOB_TICK_MS: '0',
    EMAIL_PROVIDER: 'stub',
    SMS_PROVIDER: 'stub',
    ...overrides.env,
  });
  const clock = { now: () => new Date() };
  const email = createStubEmailAdapter(store);
  const sms = createStubSmsAdapter(store);
  const ctx = { store, config, clock, email, sms };
  const app = buildApp(ctx);
  return { ctx, app, store, config };
}

/** Create a Person directly (bypasses intake) + a live session. */
export async function makeUser(ctx, { role = 'volunteer', status = 'active', first = 'Test', last = 'User', email = null, smsOptIn = false, phone = null } = {}) {
  const personId = ulid();
  const addr = email ?? `user-${personId.toLowerCase()}@example.invalid`;
  const now = new Date().toISOString();
  await ctx.store.transactWrite([
    {
      type: 'put', table: 'Person',
      item: {
        personId, firstName: first, lastName: last, email: addr, emailKey: addr, phone,
        emailVerifiedAt: now, emailOptIn: true, smsOptIn, smsOptInAt: smsOptIn ? now : null,
        status, role, consentAt: now, source: 'test', ref: null, interestsText: null,
        createdAt: now, updatedAt: now,
      },
      condition: { op: 'not_exists', attr: 'personId' },
    },
    { type: 'put', table: 'EmailLookup', item: { emailKey: addr, personId, createdAt: now }, condition: { op: 'not_exists', attr: 'emailKey' } },
  ]);
  if (status === 'active') {
    await ctx.store.put('VolunteerProfile', { personId, skills: [], interests: [], bio: '', preferredLocations: [], joinedAt: now, lastActiveAt: now, hourGoal: null });
  }
  const session = await createSession(ctx, await ctx.store.get('Person', { personId }));
  return { personId, email: addr, sessionId: session.sessionId, csrfToken: session.csrfToken };
}

export function sessionCookie(user) {
  return `armn_session=${user.sessionId}`;
}

/** Grab the pre-session CSRF cookie from a GET response (anonymous forms). */
export function csrfFromResponse(res) {
  const cookies = res.headers['set-cookie'] ?? [];
  for (const c of cookies) {
    const m = /armn_csrf=([^;]+)/.exec(c);
    if (m) return { cookie: `armn_csrf=${m[1]}`, token: m[1] };
  }
  throw new Error('no csrf cookie on response');
}

export async function devMail(store) {
  return (await store.scan('DevMail')).sort((a, b) => (a.sentAt < b.sentAt ? -1 : 1));
}

export async function outboxRows(store) {
  return store.scan('Outbox');
}

export { setFlag };
