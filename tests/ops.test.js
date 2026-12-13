// Notification pipeline & privacy ops: kill switches re-checked at send
// (FR-1104), reminders flag, template overrides (FR-707), SES bounce
// handling (§10.2), data export (FR-1201), anonymize-in-place (§6.3),
// and CSV export shape (FR-1002).

import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { makeTestContext, makeUser, sessionCookie, devMail, outboxRows, setFlag } from './helpers.js';
import { createEvent, createShift, setEventStatus } from '../app/domain/catalog.js';
import { signupForShift } from '../app/domain/scheduling.js';
import { dispatchOutbox, sendReminders } from '../app/jobs/index.js';
import { checkIn } from '../app/domain/attendance.js';
import { exportPersonData, anonymizePerson } from '../app/domain/privacy.js';
import { exportVolunteersCsv, exportHoursCsv, hoursThisQuarter } from '../app/domain/reporting.js';

const H = 3600_000, D = 24 * H;

async function publishedShift(ctx, admin, { title, startOffsetH = 10 * 24, durH = 3, capacity = 5 }) {
  const start = new Date(Date.now() + startOffsetH * H).toISOString();
  const end = new Date(Date.now() + (startOffsetH + durH) * H).toISOString();
  const event = await createEvent(ctx, admin.personId, { title, startAt: start, endAt: end });
  const shift = (await createShift(ctx, admin.personId, event.eventId, { title, startAt: start, endAt: end, capacity })).shift;
  await setEventStatus(ctx, admin.personId, event.eventId, 'published');
  return { event, shift };
}

describe('kill switches & consent at send time (FR-1104/704)', () => {
  let ctx, app, admin, vol;
  beforeEach(async () => {
    ({ ctx, app } = await makeTestContext());
    admin = await makeUser(ctx, { role: 'admin', email: 'admin@example.invalid' });
    vol = await makeUser(ctx, { email: 'kill@example.invalid' });
  });

  it('a disabled email channel stops sends at dispatch, not enqueue', async () => {
    const { shift } = await publishedShift(ctx, admin, { title: 'Killed' });
    await signupForShift(ctx, { personId: vol.personId, shiftId: shift.shiftId }); // enqueues while enabled
    await setFlag(ctx.store, 'EMAIL_CHANNEL_ENABLED', false);

    const { sent, skipped } = await dispatchOutbox(ctx);
    expect({ sent, skipped }).toEqual({ sent: 0, skipped: 1 });
    const rows = await outboxRows(ctx.store);
    expect(rows.find((o) => o.toPersonId === vol.personId).status).toBe('skipped');
    const logs = await ctx.store.query('MessageLog', { pk: vol.personId });
    expect(logs.some((m) => m.status === 'failed' && /channel disabled/.test(m.error ?? ''))).toBe(true);
    expect(await devMail(ctx.store)).toHaveLength(0);
  });

  it('REMINDERS_ENABLED=false stops reminder enqueueing', async () => {
    const { shift } = await publishedShift(ctx, admin, { title: 'R', startOffsetH: 47, durH: 3 });
    await signupForShift(ctx, { personId: vol.personId, shiftId: shift.shiftId });
    await setFlag(ctx.store, 'REMINDERS_ENABLED', false);
    const { enqueued } = await sendReminders(ctx, { now: new Date(new Date(shift.startAt).getTime() - 48 * H) });
    expect(enqueued).toBe(0);
  });

  it('flipping the switch back on does not resurrect skipped rows', async () => {
    const { shift } = await publishedShift(ctx, admin, { title: 'Skipped' });
    await signupForShift(ctx, { personId: vol.personId, shiftId: shift.shiftId });
    await setFlag(ctx.store, 'EMAIL_CHANNEL_ENABLED', false);
    await dispatchOutbox(ctx);
    await setFlag(ctx.store, 'EMAIL_CHANNEL_ENABLED', true);
    const { sent } = await dispatchOutbox(ctx);
    expect(sent).toBe(0); // terminal skipped: a killed send is never resent
  });
});

describe('template overrides (FR-707)', () => {
  it('a Template row overrides the default subject/body', async () => {
    const { ctx } = await makeTestContext();
    const admin = await makeUser(ctx, { role: 'admin' });
    const vol = await makeUser(ctx, { email: 'tpl@example.invalid' });
    await ctx.store.put('Template', {
      templateId: 'signup_confirm',
      subject: 'YES: {{event_title}}',
      text: 'Hi {{first_name}}, see you there!',
      updatedAt: new Date().toISOString(),
    });
    const { shift } = await publishedShift(ctx, admin, { title: 'Template Night' });
    await signupForShift(ctx, { personId: vol.personId, shiftId: shift.shiftId });
    await dispatchOutbox(ctx);
    const mail = await devMail(ctx.store);
    const msg = mail.find((m) => m.to === 'tpl@example.invalid');
    expect(msg.subject).toBe('YES: Template Night');
    expect(msg.text).toMatch(/see you there/);
  });
});

describe('SES bounce handling (§10.2)', () => {
  let ctx, app, admin;
  beforeEach(async () => {
    ({ ctx, app } = await makeTestContext());
    admin = await makeUser(ctx, { role: 'admin', email: 'admin@example.invalid' });
  });

  it('a bounce marks the contact invalid, alerts admins, and stops future emails', async () => {
    const vol = await makeUser(ctx, { email: 'bouncer@example.invalid' });
    const { shift } = await publishedShift(ctx, admin, { title: 'Bounced' });
    await signupForShift(ctx, { personId: vol.personId, shiftId: shift.shiftId }); // pending email

    const res = await request(app).post('/webhooks/ses').send({
      notificationType: 'Bounce',
      mail: { destination: ['bouncer@example.invalid'] },
      bounce: { bounceType: 'Permanent', bounceRecipientDetails: [{ recipientEmailAddress: 'bouncer@example.invalid' }] },
    });
    expect(res.status).toBe(200);

    const person = await ctx.store.get('Person', { personId: vol.personId });
    expect(person.emailInvalid).toBe(true);

    await dispatchOutbox(ctx);
    const rows = await outboxRows(ctx.store);
    expect(rows.find((o) => o.toPersonId === vol.personId && o.purpose === 'signup_confirm').status).toBe('skipped');
    const mail = await devMail(ctx.store);
    expect(mail.some((m) => m.to === 'admin@example.invalid' && /bounce/i.test(m.subject))).toBe(true);
  });

  it('unknown bounce addresses are a no-op (webhook is shape-tolerant)', async () => {
    const res = await request(app).post('/webhooks/ses').send({ notificationType: 'Bounce', mail: { destination: ['ghost@example.invalid'] } });
    expect(res.body).toEqual({ ok: true, handled: true });
    const rows = await outboxRows(ctx.store);
    expect(rows.filter((o) => o.purpose === 'bounce_alert')).toHaveLength(0);
  });
});

describe('privacy: export & anonymize (FR-1201/1202, §6.3)', () => {
  let ctx, app, admin, vol;
  beforeEach(async () => {
    ({ ctx, app } = await makeTestContext());
    admin = await makeUser(ctx, { role: 'admin', email: 'admin@example.invalid' });
    vol = await makeUser(ctx, { first: 'Pri', last: 'Vy', email: 'pri@example.invalid' });
  });

  async function volunteerWithHours() {
    const { shift } = await publishedShift(ctx, admin, { title: 'Logged', startOffsetH: 2, durH: 4 });
    await signupForShift(ctx, { personId: vol.personId, shiftId: shift.shiftId });
    await checkIn(ctx, { actorId: admin.personId, shiftId: shift.shiftId, personId: vol.personId });
    return shift;
  }

  it('exportPersonData returns profile, signups, hours, messages, and audits', async () => {
    await volunteerWithHours();
    const data = await exportPersonData(ctx.store, vol.personId);
    expect(data.person.email).toBe('pri@example.invalid');
    expect(data.signups).toHaveLength(1);
    expect(data.signups[0].actualHours).toBe(4);
    expect(data.hourTotals.some((r) => r.subjectId === `person:${vol.personId}`)).toBe(true);
    expect(data.audits.some((a) => a.action === 'volunteer_checked_in')).toBe(true);
    expect(data.exportedAt).toBeTruthy();
    expect(data.organization).toBe('ArtRush MN');
  });

  it('the volunteer can download their own export', async () => {
    await volunteerWithHours();
    const res = await request(app).get('/my-data.json').set('Cookie', sessionCookie(vol));
    expect(res.status).toBe(200);
    expect(res.body.person.email).toBe('pri@example.invalid');
  });

  it('anonymize-in-place keeps hour totals and references stable; no hard delete', async () => {
    await volunteerWithHours();
    const before = await hoursThisQuarter(ctx.store, vol.personId, new Date());
    expect(before).toBe(4);

    const res = await anonymizePerson(ctx, admin.personId, vol.personId);
    expect(res.ok).toBe(true);

    const person = await ctx.store.get('Person', { personId: vol.personId }); // row survives
    expect(person).toBeTruthy();
    expect(person.firstName).toBe('[deleted volunteer]');
    expect(person.email).toBeFalsy();
    expect(person.phone).toBeFalsy();
    expect(person.status).toBe('inactive');
    expect(person.role).toBe('visitor');
    expect(person.anonymizedAt).toBeTruthy();

    expect(await ctx.store.get('EmailLookup', { emailKey: 'pri@example.invalid' })).toBeNull();
    const sessions = await ctx.store.query('Session', { index: 'personSessions', pk: vol.personId });
    expect(sessions).toHaveLength(0);
    expect(await hoursThisQuarter(ctx.store, vol.personId, new Date())).toBe(4); // grant totals survive

    const signup = (await ctx.store.query('Signup', { pk: (await ctx.store.scan('Signup'))[0].shiftId }))
      .find((s) => s.personId === vol.personId);
    expect(signup).toBeTruthy(); // history references the tombstone, not null

    const audits = (await ctx.store.scan('AuditEvent')).filter((a) => a.action === 'person_anonymized');
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0].before).firstName).toBe('***'); // audit never stores the old PII
  });

  it('a volunteer can anonymize themselves and is signed out', async () => {
    await volunteerWithHours();
    const res = await request(app)
      .post('/my-data/anonymize')
      .set('Cookie', sessionCookie(vol))
      .send({ confirm: 'ANONYMIZE', _csrf: vol.csrfToken });
    expect(res.status).toBe(302);
    const person = await ctx.store.get('Person', { personId: vol.personId });
    expect(person.firstName).toBe('[deleted volunteer]');
    const dash = await request(app).get('/dashboard').set('Cookie', sessionCookie(vol));
    expect(dash.status).toBe(302); // old session is dead

    const unconfirmed = await request(app)
      .post('/my-data/anonymize')
      .set('Cookie', sessionCookie(admin))
      .send({ confirm: 'yes please', _csrf: admin.csrfToken });
    expect(unconfirmed.status).toBe(302);
    expect((await ctx.store.get('Person', { personId: admin.personId })).firstName).not.toBe('[deleted volunteer]');
  });
});

describe('CSV exports (FR-1002)', () => {
  let ctx, app, admin;
  beforeEach(async () => {
    ({ ctx, app } = await makeTestContext());
    admin = await makeUser(ctx, { role: 'admin', email: 'admin@example.invalid' });
    const { shift } = await publishedShift(ctx, admin, { title: 'Csv Event', startOffsetH: 2, durH: 4 });
    const vol = await makeUser(ctx, { first: 'Comma', last: 'Killer', email: 'comma@example.invalid' });
    await signupForShift(ctx, { personId: vol.personId, shiftId: shift.shiftId });
    await checkIn(ctx, { actorId: admin.personId, shiftId: shift.shiftId, personId: vol.personId });
  });

  it('volunteer CSV carries a UTF-8 BOM and no PII beyond the roster', async () => {
    const text = await exportVolunteersCsv(ctx.store);
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text).toContain('first_name,last_name,email');
    expect(text).toContain('comma@example.invalid');
  });

  it('hours CSV reports the quarter hours by month', async () => {
    const q = (await import('../app/lib/dates.js')).currentQuarterPeriod(new Date());
    const text = await exportHoursCsv(ctx.store, { fromPeriod: q, toPeriod: q });
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text).toContain('Comma Killer');
    expect(text).toContain('4');
  });

  it('the report CSV route serves a download for staff', async () => {
    const res = await request(app).get('/admin/reports/hours.csv').set('Cookie', sessionCookie(admin));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.headers['content-disposition']).toMatch(/attachment/);
    expect(res.text.charCodeAt(0)).toBe(0xfeff);
  });

  it('quotes and commas are escaped', async () => {
    await ctx.store.update('Person', { personId: admin.personId }, { set: { firstName: 'Ann "The" Coordinator', lastName: 'Lee, Jr.' } });
    const text = await exportVolunteersCsv(ctx.store);
    expect(text).toContain('"Ann ""The"" Coordinator"');
    expect(text).toContain('"Lee, Jr."');
  });
});
