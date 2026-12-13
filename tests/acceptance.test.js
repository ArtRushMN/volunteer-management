// REQUIREMENTS §8 acceptance scenarios — this IS the Phase 1 acceptance
// gate (ARCHITECTURE §15 "Flow"). Run against stub providers.

import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { makeTestContext, makeUser, sessionCookie, csrfFromResponse, devMail, outboxRows, setFlag } from './helpers.js';
import { createEvent, createShift, setEventStatus } from '../app/domain/catalog.js';
import { signupForShift } from '../app/domain/scheduling.js';
import { sendReminders, dispatchOutbox } from '../app/jobs/index.js';
import { hoursThisQuarter } from '../app/domain/reporting.js';

const H = 3600_000, D = 24 * H;

describe('Scenario 1 — apply as a visitor', () => {
  let ctx, app;
  beforeEach(async () => {
    ({ ctx, app } = await makeTestContext());
  });

  it('creates a pending Person, sends the verification email, no SMS', async () => {
    const agent = request(app);
    const page = await agent.get('/volunteer/apply?source=canva&ref=fall-festival');
    expect(page.status).toBe(200);
    const csrf = csrfFromResponse(page);

    const res = await agent
      .post('/volunteer/apply?source=canva&ref=fall-festival')
      .set('Cookie', csrf.cookie)
      .send({
        firstName: 'Vol', lastName: 'Unteer', email: 'volunteer@example.invalid',
        phone: '651-555-0123', interests: 'kids crafts', smsOptIn: 'on', _csrf: csrf.token,
      });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/volunteer/pending');

    const person = await ctx.store.get('Person', { personId: (await ctx.store.get('EmailLookup', { emailKey: 'volunteer@example.invalid' })).personId });
    expect(person.status).toBe('pending');
    expect(person.consentAt).toBeTruthy();
    expect(person.source).toBe('canva');
    expect(person.ref).toBe('fall-festival');
    expect(person.smsOptIn).toBe(true); // FR-103 explicit opt-in captured
    expect(person.emailVerifiedAt).toBeFalsy(); // FR-102 still pending verification

    const { sent } = await dispatchOutbox(ctx); // stub delivers
    const mail = await devMail(ctx.store);
    expect(sent).toBeGreaterThan(0);
    const verify = mail.find((m) => /confirm your email/i.test(m.subject));
    expect(verify).toBeTruthy();
    expect(verify.to).toBe('volunteer@example.invalid');
    expect(verify.text).toMatch(/\/verify-email\?token=[a-f0-9]{64}/);
    // "no SMS is sent": SMS is a disabled channel in Phase 1 and no sms row exists.
    const sms = await ctx.store.scan('MessageLog', { filter: { op: '=', left: 'channel', right: { val: 'sms' } } });
    expect(sms).toHaveLength(0);
  });

  it('duplicate applications do not reveal the existing account', async () => {
    await makeUser(ctx, { email: 'taken@example.invalid', status: 'active' });
    const page = await request(app).get('/volunteer/apply');
    const csrf = csrfFromResponse(page);
    const res = await request(app)
      .post('/volunteer/apply')
      .set('Cookie', csrf.cookie)
      .send({ firstName: 'Dup', lastName: 'Licate', email: 'TAKEN@example.invalid', _csrf: csrf.token });
    expect(res.status).toBe(302); // same outcome as any successful apply
    const people = await ctx.store.scan('Person', { filter: { op: '=', left: 'email', right: { val: 'taken@example.invalid' } } });
    expect(people).toHaveLength(1);
  });
});

describe('Scenario 2 — approve an applicant', () => {
  let ctx, app, admin;
  beforeEach(async () => {
    ({ ctx, app } = await makeTestContext());
    admin = await makeUser(ctx, { role: 'admin', first: 'Ada', last: 'Admin', email: 'admin@example.invalid' });
  });

  async function verifiedApplicant() {
    const page = await request(app).get('/volunteer/apply');
    const csrf = csrfFromResponse(page);
    await request(app)
      .post('/volunteer/apply')
      .set('Cookie', csrf.cookie)
      .send({ firstName: 'App', lastName: 'Liant', email: 'appl@example.invalid', _csrf: csrf.token });
    await dispatchOutbox(ctx);
    const mail = await devMail(ctx.store);
    const link = /\/verify-email\?token=([a-f0-9]{64})/.exec(mail.find((m) => m.to === 'appl@example.invalid').text);
    await request(app).get(`/verify-email?token=${link[1]}`);
    return ctx.store.get('EmailLookup', { emailKey: 'appl@example.invalid' });
  }

  it('approves a verified applicant: active + welcome email with single-use link + audit', async () => {
    const lookup = await verifiedApplicant();
    const res = await request(app)
      .post(`/admin/applicants/${lookup.personId}/approve`)
      .set('Cookie', sessionCookie(admin))
      .send({ _csrf: admin.csrfToken });
    expect(res.status).toBe(302);

    const person = await ctx.store.get('Person', { personId: lookup.personId });
    expect(person.status).toBe('active');

    await dispatchOutbox(ctx);
    const welcome = (await devMail(ctx.store)).find((m) => m.to === 'appl@example.invalid' && /welcome/i.test(m.subject));
    expect(welcome).toBeTruthy();
    const signinLink = /\/signin\/consume\?token=([A-Za-z0-9_-]{43,64})/.exec(welcome.text);
    expect(signinLink).toBeTruthy();

    // single-use: first consume signs in; replay is rejected (§6)
    const first = await request(app).get(`/signin/consume?token=${signinLink[1]}`);
    expect(first.status).toBe(302);
    expect(first.headers.location).toBe('/dashboard');
    const replay = await request(app).get(`/signin/consume?token=${signinLink[1]}`);
    expect(replay.status).toBe(400);

    const audits = (await ctx.store.scan('AuditEvent')).filter((a) => a.action === 'applicant_approved');
    expect(audits).toHaveLength(1);
    expect(audits[0].actorId).toBe(admin.personId);
    expect(audits[0].createdAt).toBeTruthy();
  });

  it('blocks approval of an unverified email (FR-102)', async () => {
    const page = await request(app).get('/volunteer/apply');
    const csrf = csrfFromResponse(page);
    await request(app)
      .post('/volunteer/apply')
      .set('Cookie', csrf.cookie)
      .send({ firstName: 'No', lastName: 'Verify', email: 'noverify@example.invalid', _csrf: csrf.token });
    const lookup = await ctx.store.get('EmailLookup', { emailKey: 'noverify@example.invalid' });
    const res = await request(app)
      .post(`/admin/applicants/${lookup.personId}/approve`)
      .set('Cookie', sessionCookie(admin))
      .send({ _csrf: admin.csrfToken });
    expect(res.status).toBe(302);
    const person = await ctx.store.get('Person', { personId: lookup.personId });
    expect(person.status).toBe('pending'); // unchanged
  });
});

describe('Scenario 3 — sign up and get reminded', () => {
  let ctx, app, event, shift, others;
  beforeEach(async () => {
    ({ ctx, app } = await makeTestContext());
    const admin = await makeUser(ctx, { role: 'admin' });
    event = await createEvent(ctx, admin.personId, {
      title: 'Gallery Night', startAt: new Date(Date.now() + 47 * H).toISOString(),
      endAt: new Date(Date.now() + 47 * H + 3 * H).toISOString(),
    });
    shift = (await createShift(ctx, admin.personId, event.eventId, {
      title: 'Doors', startAt: event.startAt, endAt: new Date(Date.now() + 50 * H).toISOString(), capacity: 4,
    })).shift;
    await setEventStatus(ctx, admin.personId, event.eventId, 'published');
    others = [];
    for (let i = 0; i < 3; i++) {
      const u = await makeUser(ctx, { first: `V${i}`, last: 'Volunteer', email: `v${i}@example.invalid` });
      others.push(u);
      await signupForShift(ctx, { personId: u.personId, shiftId: shift.shiftId });
    }
  });

  it('the 4th volunteer becomes confirmed and receives a confirmation email', async () => {
    const me = await makeUser(ctx, { first: 'Fourth', last: 'Volunteer', email: 'me@example.invalid' });
    const res = await request(app)
      .post(`/events/${event.eventId}/signup`)
      .set('Cookie', sessionCookie(me))
      .send({ shiftId: shift.shiftId, _csrf: me.csrfToken });
    expect(res.status).toBe(302);

    const signup = await ctx.store.get('Signup', { shiftId: shift.shiftId, personId: me.personId });
    expect(signup.status).toBe('confirmed');
    const fresh = await ctx.store.get('Shift', { shiftId: shift.shiftId });
    expect(fresh.confirmedCount).toBe(4);

    await dispatchOutbox(ctx);
    const confirm = (await devMail(ctx.store)).find((m) => m.to === 'me@example.invalid' && /signed up/i.test(m.subject));
    expect(confirm).toBeTruthy();
  });

  it('a reminder is enqueued once for the 48h window (no double-send)', async () => {
    const me = await makeUser(ctx, { email: 'me@example.invalid' });
    await signupForShift(ctx, { personId: me.personId, shiftId: shift.shiftId });

    const shiftStart = new Date(shift.startAt).getTime();
    const now48 = new Date(shiftStart - 48 * H);
    await sendReminders(ctx, { now: now48 });
    let rows = await outboxRows(ctx.store);
    expect(rows.filter((o) => o.purpose === 'reminder' && o.toPersonId === me.personId)).toHaveLength(1);

    // re-run (idempotent): no second reminder for the same signup
    await sendReminders(ctx, { now: new Date(shiftStart - 47.9 * H) });
    rows = await outboxRows(ctx.store);
    expect(rows.filter((o) => o.purpose === 'reminder' && o.toPersonId === me.personId)).toHaveLength(1);

    const before = (await devMail(ctx.store)).filter((m) => /reminder/i.test(m.subject)).length;
    expect(before).toBe(0); // nothing dispatched yet — outbox holds one pending
    await dispatchOutbox(ctx);
    const mail = await devMail(ctx.store);
    expect(mail.filter((m) => m.to === 'me@example.invalid' && /reminder/i.test(m.subject))).toHaveLength(1);
  });

  it('honors email opt-out for reminders', async () => {
    const me = await makeUser(ctx, { email: 'quiet@example.invalid' });
    await ctx.store.update('Person', { personId: me.personId }, { set: { emailOptIn: false } });
    await signupForShift(ctx, { personId: me.personId, shiftId: shift.shiftId });
    await sendReminders(ctx, { now: new Date(new Date(shift.startAt).getTime() - 48 * H) });
    const mine = (await outboxRows(ctx.store)).filter(
      (o) => o.purpose === 'reminder' && o.toPersonId === me.personId,
    );
    expect(mine).toHaveLength(0); // opted out of non-transactional email (FR-702)
  });
});

describe('Scenario 4 — waitlist promotion', () => {
  let ctx, app, event, shift, a, b, c;
  beforeEach(async () => {
    ({ ctx, app } = await makeTestContext());
    const admin = await makeUser(ctx, { role: 'admin' });
    event = await createEvent(ctx, admin.personId, {
      title: 'Full Thing', startAt: new Date(Date.now() + 10 * D).toISOString(),
      endAt: new Date(Date.now() + 10 * D + 3 * H).toISOString(),
    });
    shift = (await createShift(ctx, admin.personId, event.eventId, {
      title: 'Only One', startAt: event.startAt, endAt: new Date(Date.now() + 10 * D + 3 * H).toISOString(), capacity: 1,
    })).shift;
    await setEventStatus(ctx, admin.personId, event.eventId, 'published');
    [a, b, c] = [
      await makeUser(ctx, { first: 'Annesa', email: 'a@example.invalid' }),
      await makeUser(ctx, { first: 'Billy', email: 'b@example.invalid' }),
      await makeUser(ctx, { first: 'Cora', email: 'c@example.invalid' }),
    ];
    await signupForShift(ctx, { personId: a.personId, shiftId: shift.shiftId }); // confirmed
    await signupForShift(ctx, { personId: b.personId, shiftId: shift.shiftId }); // waitlisted 1st
    await signupForShift(ctx, { personId: c.personId, shiftId: shift.shiftId }); // waitlisted 2nd
  });

  it('canceling the only confirmed volunteer promotes the first in line', async () => {
    const res = await request(app)
      .post(`/events/${event.eventId}/cancel`)
      .set('Cookie', sessionCookie(a))
      .send({ shiftId: shift.shiftId, _csrf: a.csrfToken });
    expect(res.status).toBe(302);

    const promoted = await ctx.store.get('Signup', { shiftId: shift.shiftId, personId: b.personId });
    expect(promoted.status).toBe('confirmed');
    const stillWaiting = await ctx.store.get('Signup', { shiftId: shift.shiftId, personId: c.personId });
    expect(stillWaiting.status).toBe('waitlisted');

    await dispatchOutbox(ctx);
    const mail = await devMail(ctx.store);
    expect(mail.find((m) => m.to === 'b@example.invalid' && /spot opened up/i.test(m.subject))).toBeTruthy();
    expect(mail.find((m) => m.to === 'a@example.invalid' && /canceled/i.test(m.subject))).toBeTruthy();
  });

  it('leaves the counter consistent: confirmedCount stays 1, waitlist shrinks', async () => {
    const { cancelSignup } = await import('../app/domain/scheduling.js');
    await cancelSignup(ctx, { shiftId: shift.shiftId, personId: a.personId });
    const fresh = await ctx.store.get('Shift', { shiftId: shift.shiftId });
    expect(fresh.confirmedCount).toBe(1);
    const live = await ctx.store.query('Signup', { pk: shift.shiftId });
    expect(live.filter((s) => s.status === 'confirmed')).toHaveLength(1);
    expect(live.filter((s) => s.status === 'waitlisted')).toHaveLength(1);
  });
});

describe('Scenario 5 — event-day check-in', () => {
  let ctx, app, admin, coordinator, volunteer, event, shift;
  beforeEach(async () => {
    ({ ctx, app } = await makeTestContext());
    admin = await makeUser(ctx, { role: 'admin' });
    coordinator = await makeUser(ctx, { role: 'coordinator', first: 'Cal', last: 'Rd', email: 'coord@example.invalid' });
    volunteer = await makeUser(ctx, { first: 'Val', last: 'Unteer', email: 'val@example.invalid' });
    const start = new Date(Date.now() + 2 * H).toISOString();
    const end = new Date(Date.now() + 6 * H).toISOString();
    event = await createEvent(ctx, admin.personId, { title: 'Open Studio', startAt: start, endAt: end });
    shift = (await createShift(ctx, admin.personId, event.eventId, { title: 'Welcome desk', startAt: start, endAt: end, capacity: 2 })).shift;
    await setEventStatus(ctx, admin.personId, event.eventId, 'published');
    await signupForShift(ctx, { personId: volunteer.personId, shiftId: shift.shiftId });
  });

  it('checking in stores checked_in_at + actual_hours and the quarter report shows them', async () => {
    const res = await request(app)
      .post(`/coordinator/shifts/${shift.shiftId}/check-in`)
      .set('Cookie', sessionCookie(coordinator))
      .send({ personId: volunteer.personId, idem: 'test-key-1', _csrf: coordinator.csrfToken });
    expect(res.status).toBe(302);

    const signup = await ctx.store.get('Signup', { shiftId: shift.shiftId, personId: volunteer.personId });
    expect(signup.checkedInAt).toBeTruthy();
    expect(signup.actualHours).toBe(signup.scheduledHours);

    const q = await hoursThisQuarter(ctx.store, volunteer.personId, new Date());
    expect(q).toBe(signup.scheduledHours);

    // roster shows them as checked in
    const roster = await request(app)
      .get(`/coordinator/shifts/${shift.shiftId}/roster`)
      .set('Cookie', sessionCookie(coordinator));
    expect(roster.status).toBe(200);
    expect(roster.text).toMatch(/checked in/i);
    expect(roster.text).toMatch(/Val Unteer/);

    // and the hours report (quarter totals) includes them
    const report = await request(app)
      .get('/admin/reports')
      .set('Cookie', sessionCookie(coordinator));
    expect(report.status).toBe(200);
    expect(report.text).toMatch(/Val Unteer/);
  });

  it('replaying the same idempotency key does not double the hours (FR-806)', async () => {
    const post = () =>
      request(app)
        .post(`/coordinator/shifts/${shift.shiftId}/check-in`)
        .set('Cookie', sessionCookie(coordinator))
        .send({ personId: volunteer.personId, idem: 'replayed-key', _csrf: coordinator.csrfToken });
    await post();
    await post();
    const q = await hoursThisQuarter(ctx.store, volunteer.personId, new Date());
    const signup = await ctx.store.get('Signup', { shiftId: shift.shiftId, personId: volunteer.personId });
    expect(q).toBe(signup.scheduledHours);
  });

  it('checkout with adjusted hours moves the quarter totals by the delta', async () => {
    await request(app)
      .post(`/coordinator/shifts/${shift.shiftId}/check-in`)
      .set('Cookie', sessionCookie(coordinator))
      .send({ personId: volunteer.personId, _csrf: coordinator.csrfToken });
    await request(app)
      .post(`/coordinator/shifts/${shift.shiftId}/check-out`)
      .set('Cookie', sessionCookie(coordinator))
      .send({ personId: volunteer.personId, actualHours: 1.5, _csrf: coordinator.csrfToken });

    const q = await hoursThisQuarter(ctx.store, volunteer.personId, new Date());
    expect(q).toBe(1.5);
    const signup = await ctx.store.get('Signup', { shiftId: shift.shiftId, personId: volunteer.personId });
    expect(signup.status).toBe('completed');
    expect(signup.checkedOutAt).toBeTruthy();
  });

  it('marks a no-show without recording hours', async () => {
    await request(app)
      .post(`/coordinator/shifts/${shift.shiftId}/no-show`)
      .set('Cookie', sessionCookie(coordinator))
      .send({ personId: volunteer.personId, _csrf: coordinator.csrfToken });
    const signup = await ctx.store.get('Signup', { shiftId: shift.shiftId, personId: volunteer.personId });
    expect(signup.status).toBe('no_show');
    const q = await hoursThisQuarter(ctx.store, volunteer.personId, new Date());
    expect(q).toBe(0);
  });
});

describe('Scenario 6 — unsubscribe (STOP)', () => {
  let ctx, app, volunteer;
  beforeEach(async () => {
    ({ ctx, app } = await makeTestContext());
    volunteer = await makeUser(ctx, { first: 'Texty', last: 'McNumber', email: 'texty@example.invalid', smsOptIn: true, phone: '+16515550111' });
    await setFlag(ctx.store, 'SMS_CHANNEL_ENABLED', true); // exercise the guard; prod stays false
  });

  it('STOP flips sms_opt_in immediately with timestamp, auditable', async () => {
    const res = await request(app).post('/webhooks/sms-inbound').send({ phone: '+16515550111', message: 'STOP' });
    expect(res.status).toBe(200);

    const person = await ctx.store.get('Person', { personId: volunteer.personId });
    expect(person.smsOptIn).toBe(false);
    expect(person.smsOptInAt).toBeTruthy();

    const audits = (await ctx.store.scan('AuditEvent')).filter((a) => a.action === 'sms_opt_out' && a.targetId === volunteer.personId);
    expect(audits.length).toBeGreaterThan(0);
  });

  it('no further SMS is sent after STOP (checked at send time)', async () => {
    await request(app).post('/webhooks/sms-inbound').send({ phone: '+16515550111', message: 'STOP' });
    // queue a notification email->sms for this person: reminder on a signup
    const admin = await makeUser(ctx, { role: 'admin' });
    const start = new Date(Date.now() + 48 * H).toISOString();
    const end = new Date(Date.now() + 51 * H).toISOString();
    const event = await createEvent(ctx, admin.personId, { title: 'R', startAt: start, endAt: end });
    const shift = (await createShift(ctx, admin.personId, event.eventId, { title: 'S', startAt: start, endAt: end, capacity: 2 })).shift;
    await setEventStatus(ctx, admin.personId, event.eventId, 'published');
    // direct SMS outbox row (what a Phase-2 reminder would create)
    await ctx.store.put('Outbox', {
      dedupeKey: `sms:reminder:test:${volunteer.personId}`, channel: 'sms', status: 'pending',
      to: '+16515550111', toPersonId: volunteer.personId, purpose: 'reminder', subject: null, text: 'Reminder!',
      createdAt: new Date().toISOString(), attempts: 0,
    });
    await dispatchOutbox(ctx);
    const smsLogs = (await ctx.store.query('MessageLog', { pk: volunteer.personId })).filter((m) => m.channel === 'sms');
    expect(smsLogs.some((m) => m.status === 'sent')).toBe(false);
    expect(smsLogs.some((m) => m.status === 'opted_out' || m.error === 'sms opt-out')).toBe(true);
  });
});
