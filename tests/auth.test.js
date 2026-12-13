// §6 auth rules beyond the §8 scenarios: single-use/expired magic links,
// enumeration resistance, CSRF (NFR-18), rate limiting (NFR-19), and
// server-side session revocation (force sign-out / sign-out).

import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { makeTestContext, makeUser, sessionCookie, csrfFromResponse, devMail } from './helpers.js';
import { dispatchOutbox } from '../app/jobs/index.js';

async function anonAgent(app) {
  const page = await request(app).get('/signin');
  return csrfFromResponse(page);
}

async function sendMagicLink(app, email) {
  const csrf = await anonAgent(app);
  const res = await request(app)
    .post('/signin/send')
    .set('Cookie', csrf.cookie)
    .send({ email, _csrf: csrf.token });
  return res;
}

async function extractToken(ctx, email) {
  await dispatchOutbox(ctx);
  const mail = await devMail(ctx.store);
  const msg = mail.find((m) => m.to === email && /sign-in link/i.test(m.subject));
  const m = /\/signin\/consume\?token=([A-Za-z0-9_-]{43})/.exec(msg.text);
  return m[1];
}

describe('magic-link sign-in (§6)', () => {
  let ctx, app;
  beforeEach(async () => {
    ({ ctx, app } = await makeTestContext());
  });

  it('issues a single-use link that creates a live session; replay is rejected', async () => {
    const u = await makeUser(ctx, { email: 'magic@example.invalid' });
    const res = await sendMagicLink(app, 'magic@example.invalid');
    expect(res.status).toBe(200);

    const token = await extractToken(ctx, 'magic@example.invalid');
    const consume = await request(app).get(`/signin/consume?token=${token}`);
    expect(consume.status).toBe(302);
    expect(consume.headers.location).toBe('/dashboard');
    const sess = /armn_session=([^;]+)/.exec(consume.headers['set-cookie'].join(';'));
    expect(sess).toBeTruthy();

    const dash = await request(app).get('/dashboard').set('Cookie', `armn_session=${sess[1]}`);
    expect(dash.status).toBe(200);

    const replay = await request(app).get(`/signin/consume?token=${token}`);
    expect(replay.status).toBe(400);
  });

  it('expired links are rejected', async () => {
    await makeUser(ctx, { email: 'stale@example.invalid' });
    await sendMagicLink(app, 'stale@example.invalid');
    const token = await extractToken(ctx, 'stale@example.invalid');
    for (const t of await ctx.store.scan('SignInToken')) {
      await ctx.store.update('SignInToken', { tokenHash: t.tokenHash }, { set: { expiresAt: new Date(Date.now() - 1000).toISOString() } });
    }
    const res = await request(app).get(`/signin/consume?token=${token}`);
    expect(res.status).toBe(400);
    expect(res.text).toMatch(/expired/i);
  });

  it('unknown emails and non-active accounts get the identical response with no token', async () => {
    const pending = await makeUser(ctx, { email: 'pending@example.invalid', status: 'pending' });
    const csrf = await anonAgent(app); // same CSRF pair for both POSTs → byte-identical renders
    const forUnknown = await request(app)
      .post('/signin/send').set('Cookie', csrf.cookie).send({ email: 'nobody@example.invalid', _csrf: csrf.token });
    const forPending = await request(app)
      .post('/signin/send').set('Cookie', csrf.cookie).send({ email: 'pending@example.invalid', _csrf: csrf.token });
    expect(forUnknown.status).toBe(200);
    expect(forPending.text).toBe(forUnknown.text); // no enumeration signal
    const rows = await ctx.store.scan('SignInToken');
    expect(rows.filter((r) => r.personId === pending.personId)).toHaveLength(0);
  });

  it('the next parameter is sanitized to a same-site path', async () => {
    await makeUser(ctx, { email: 'next@example.invalid' });
    await sendMagicLink(app, 'next@example.invalid');
    const token = await extractToken(ctx, 'next@example.invalid');
    const res = await request(app).get(`/signin/consume?token=${token}&next=${encodeURIComponent('https://evil.example.com/phish')}`);
    expect(res.headers.location).toBe('/dashboard');
  });

  it('rate limits repeat send requests (NFR-19)', async () => {
    await makeUser(ctx, { email: 'spam@example.invalid' });
    const csrf = await anonAgent(app);
    let lastStatus = 0;
    for (let i = 0; i < 6; i++) {
      const res = await request(app)
        .post('/signin/send')
        .set('Cookie', csrf.cookie)
        .send({ email: 'spam@example.invalid', _csrf: csrf.token });
      lastStatus = res.status;
    }
    expect(lastStatus).toBe(429);
  });
});

describe('CSRF (NFR-18)', () => {
  let ctx, app, user;
  beforeEach(async () => {
    ({ ctx, app } = await makeTestContext());
    user = await makeUser(ctx, { email: 'csrf@example.invalid' });
  });

  it('a POST with a mismatched token is rejected for a live session', async () => {
    const res = await request(app)
      .post('/profile/email-opt-in')
      .set('Cookie', sessionCookie(user))
      .send({ _csrf: 'wrong-token' });
    expect(res.status).toBe(403);
    const person = await ctx.store.get('Person', { personId: user.personId });
    expect(person.emailOptIn).toBe(true); // unchanged
  });

  it('a session cookie without the form token is rejected', async () => {
    const res = await request(app)
      .post('/signout')
      .set('Cookie', sessionCookie(user))
      .send({});
    expect(res.status).toBe(403);
    const dash = await request(app).get('/dashboard').set('Cookie', sessionCookie(user));
    expect(dash.status).toBe(200); // session survived the rejected request
  });

  it('anonymous POSTs need the double-submit cookie, not just the token', async () => {
    const csrf = await anonAgent(app);
    const missing = await request(app)
      .post('/volunteer/apply')
      .send({ firstName: 'N', lastName: 'O', email: 'nocoookie@example.invalid', _csrf: csrf.token });
    expect(missing.status).toBe(403);
  });

  it('provider webhooks are exempt (no cookies/tokens)', async () => {
    const res = await request(app).post('/webhooks/sms-inbound').send({ phone: '+16515559999', message: 'HELP' });
    expect(res.status).toBe(200);
  });
});

describe('session revocation (§6)', () => {
  let ctx, app, admin, volunteer;
  beforeEach(async () => {
    ({ ctx, app } = await makeTestContext());
    admin = await makeUser(ctx, { role: 'admin', email: 'admin@example.invalid' });
    volunteer = await makeUser(ctx, { email: 'revoked@example.invalid' });
  });

  it('force sign-out destroys every session for that person', async () => {
    const before = await request(app).get('/dashboard').set('Cookie', sessionCookie(volunteer));
    expect(before.status).toBe(200);

    const res = await request(app)
      .post(`/admin/people/${volunteer.personId}/sign-out`)
      .set('Cookie', sessionCookie(admin))
      .send({ _csrf: admin.csrfToken });
    expect(res.status).toBe(302);

    const after = await request(app).get('/dashboard').set('Cookie', sessionCookie(volunteer));
    expect(after.status).toBe(302);
    expect(after.headers.location).toMatch(/^\/signin\?next=/);
    const sessions = await ctx.store.query('Session', { index: 'personSessions', pk: volunteer.personId });
    expect(sessions).toHaveLength(0);
  });

  it('sign-out clears the session server-side', async () => {
    const res = await request(app)
      .post('/signout')
      .set('Cookie', sessionCookie(volunteer))
      .send({ _csrf: volunteer.csrfToken });
    expect(res.status).toBe(302);
    const after = await request(app).get('/dashboard').set('Cookie', sessionCookie(volunteer));
    expect(after.status).toBe(302);
  });

  it('an inactive person cannot use their old session', async () => {
    await ctx.store.update('Person', { personId: volunteer.personId }, { set: { status: 'blocked' } });
    const res = await request(app).get('/dashboard').set('Cookie', sessionCookie(volunteer));
    expect(res.status).toBe(302);
    const sessions = await ctx.store.query('Session', { index: 'personSessions', pk: volunteer.personId });
    expect(sessions).toHaveLength(0);
  });
});
