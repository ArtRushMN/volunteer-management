// Seed script (REQUIREMENTS §13 required deliverable): an admin, a
// coordinator, 5 active volunteers, 1 pending applicant, a published demo
// event with shifts (some confirmed, one waitlisted), and one completed
// past event with hours so the reports show real numbers.
//
// Usage: npm run seed   (idempotent: skips if the admin already exists)

import { buildContext } from '../app/context.js';
import { ulid } from '../app/lib/ids.js';
import { createApplicant } from '../app/domain/people.js';
import { createEvent, createShift, setEventStatus } from '../app/domain/catalog.js';
import { signupForShift } from '../app/domain/scheduling.js';
import { hoursBetween } from '../app/lib/dates.js';
import { log } from '../app/lib/logging.js';

const now = Date.now();
const iso = (msFromNow) => new Date(now + msFromNow).toISOString();
const H = 3600_000, D = 24 * H;

const VOLUNTEERS = [
  ['Jordan', 'Rivera', 'jordan@example.invalid', '+16515550101'],
  ['Sam', 'Chen', 'sam@example.invalid', '+16515550102'],
  ['Ana', 'Gutierrez', 'ana@example.invalid', '+16515550103'],
  ['Devon', 'Okafor', 'devon@example.invalid', '+16515550104'],
  ['Ruth', 'Boberg', 'ruth@example.invalid', '+16515550105'],
];

async function seedUser(ctx, { first, last, email, phone, role }) {
  const { store } = ctx;
  const existing = await store.get('EmailLookup', { emailKey: email });
  if (existing) return existing.personId;
  const personId = ulid();
  const ts = iso(-30 * D);
  await store.transactWrite([
    {
      type: 'put', table: 'Person',
      item: {
        personId, firstName: first, lastName: last, email, emailKey: email, phone,
        emailVerifiedAt: ts, emailOptIn: true, smsOptIn: false, smsOptInAt: null,
        status: 'active', role, consentAt: ts, source: 'seed', ref: null,
        interestsText: null, createdAt: ts, updatedAt: ts,
      },
      condition: { op: 'not_exists', attr: 'personId' },
    },
    { type: 'put', table: 'EmailLookup', item: { emailKey: email, personId, createdAt: ts }, condition: { op: 'not_exists', attr: 'emailKey' } },
  ]);
  await store.put('VolunteerProfile', {
    personId, skills: [], interests: ['events', 'community'], bio: '', preferredLocations: [],
    joinedAt: ts, lastActiveAt: ts, hourGoal: null,
  });
  return personId;
}

const ctx = await buildContext();
const { store } = ctx;

if (await store.get('EmailLookup', { emailKey: ctx.config.seedAdminEmail.toLowerCase() })) {
  log.info('seed: already seeded, nothing to do');
  process.exit(0);
}

log.info('seeding…');

const admin = await seedUser(ctx, { first: 'Wendy', last: 'Admin', email: ctx.config.seedAdminEmail, phone: '+16515550001', role: 'admin' });
await seedUser(ctx, { first: 'Cal', last: 'Coordinator', email: ctx.config.seedCoordinatorEmail, phone: '+16515550002', role: 'coordinator' });
const vols = [];
for (const [f, l, e, p] of VOLUNTEERS) vols.push(await seedUser(ctx, { first: f, last: l, email: e, phone: p, role: 'volunteer' }));

// One pending applicant (verification link visible on /dev/outbox).
await createApplicant(store, {
  firstName: 'Pat', lastName: 'Newperson', email: 'pat@example.invalid', phone: '+16515550199',
  interests: 'painting, kids crafts', notes: '', smsOptIn: false,
}, 'http://localhost:3000');

// --- demo event (published) with shifts & signups ---
const event = await createEvent(ctx, admin, {
  title: 'Community Art Market',
  description: 'Monthly market at Iron Horse Arts: booths, kids’ art corner, coffee cart.',
  location: 'Iron Horse Arts, Rush City, MN',
  startAt: iso(7 * D), endAt: iso(7 * D + 5 * H),
  contactEmail: 'hello@artrushmn.example',
});
const shift1 = await createShift(ctx, admin, event.eventId, {
  title: 'Setup crew', startAt: iso(7 * D - 2 * H), endAt: iso(7 * D), capacity: 3, notes: 'Bring a dolly if you have one',
});
const shift2 = await createShift(ctx, admin, event.eventId, {
  title: 'Greeters', startAt: iso(7 * D), endAt: iso(7 * D + 3 * H), capacity: 2, notes: '',
});
const shift3 = await createShift(ctx, admin, event.eventId, {
  title: 'Teardown', startAt: iso(7 * D + 3 * H), endAt: iso(7 * D + 5 * H), capacity: 4, notes: '',
});
await setEventStatus(ctx, admin, event.eventId, 'published');

// Jordan + Sam on setup; Ana + Devon greet (shift2 full); Ruth waits for greet.
await signupForShift(ctx, { personId: vols[0], shiftId: shift1.shift.shiftId });
await signupForShift(ctx, { personId: vols[1], shiftId: shift1.shift.shiftId });
await signupForShift(ctx, { personId: vols[2], shiftId: shift2.shift.shiftId });
await signupForShift(ctx, { personId: vols[3], shiftId: shift2.shift.shiftId });
await signupForShift(ctx, { personId: vols[4], shiftId: shift2.shift.shiftId }); // waitlisted

// --- a finished event last month with hours (for reports) ---
const pastEvent = await createEvent(ctx, admin, {
  title: 'Winter Printmaking Workshop',
  description: 'Two-session printmaking workshop for middle-schoolers.',
  location: 'Iron Horse Arts, Rush City, MN',
  startAt: iso(-35 * D), endAt: iso(-35 * D + 4 * H),
  contactEmail: null,
});
const pastShift = await createShift(ctx, admin, pastEvent.eventId, {
  title: 'Workshop helper', startAt: iso(-35 * D), endAt: iso(-35 * D + 4 * H), capacity: 3, notes: '',
});
await setEventStatus(ctx, admin, pastEvent.eventId, 'published');
const monthPeriod = iso(-35 * D).slice(0, 7);
for (let i = 0; i < 3; i++) {
  const v = vols[i];
  await store.put('Signup', {
    shiftId: pastShift.shift.shiftId, personId: v, eventId: pastEvent.eventId,
    shiftStartAt: pastShift.shift.startAt, shiftEndAt: pastShift.shift.endAt,
    status: 'completed', createdAt: iso(-36 * D), updatedAt: iso(-35 * D),
    scheduledHours: hoursBetween(pastShift.shift.startAt, pastShift.shift.endAt),
    actualHours: 4, checkedInAt: iso(-35 * D), checkedOutAt: iso(-35 * D + 4 * H),
    checkinMethod: 'admin', signupId: ulid(),
  });
  await store.update('Shift', { shiftId: pastShift.shift.shiftId }, { add: { confirmedCount: 1 } });
  for (const subjectId of [`person:${v}`, `event:${pastEvent.eventId}`]) {
    await store.update('HourTotals', { period: monthPeriod, subjectId }, { add: { hours: 4 } });
  }
}

store.flushSync();
log.info('seed complete', { volunteers: 5, events: 2 });
log.info('sign in via /signin with a seeded email and follow the link on /dev/outbox');
process.exit(0);
