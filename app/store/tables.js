// Table registry (ARCHITECTURE.md §6): one table per aggregate, key schemas
// and GSI definitions in one readable place. The memory store uses this for
// index emulation; the DynamoDB adapter uses it for index names.
//
// GSI entries map to real GSIs in infra/template.yaml (keep the names and
// projected keys in sync). The memory store ignores names and just filters.

export const TABLES = {
  Person: {
    pk: 'personId',
    gsIs: {
      statusLastActive: { pk: 'status', sk: 'lastActiveAt' },
    },
  },
  // Uniqueness + login lookup (ARCHITECTURE §6.1): conditional put on the
  // email-lookup item enforces unique normalized email.
  EmailLookup: { pk: 'emailKey' },
  VolunteerProfile: { pk: 'personId' },
  Availability: { pk: 'personId', sk: 'availId' },
  Event: {
    pk: 'eventId',
    gsIs: { statusStartAt: { pk: 'status', sk: 'startAt' } },
  },
  Shift: {
    pk: 'shiftId',
    gsIs: {
      eventShifts: { pk: 'eventId', sk: 'startAt' },
      upcoming: { pk: 'upcomingKey', sk: 'startAt' },
    },
  },
  Signup: {
    pk: 'shiftId',
    sk: 'personId',
    gsIs: { personSignups: { pk: 'personId', sk: 'shiftStartAt' } },
  },
  SignupEvent: {
    pk: 'shiftId',
    sk: 'personEvent', // `${personId}#${timestamp}`
    gsIs: { personHistory: { pk: 'personId', sk: 'personEvent' } },
  },
  Outbox: {
    pk: 'dedupeKey',
    gsIs: { byStatus: { pk: 'status', sk: 'createdAt' } },
  },
  MessageLog: { pk: 'personId', sk: 'channelStamp' },
  HourTotals: { pk: 'period', sk: 'subjectId' },
  AuditEvent: {
    pk: 'auditId',
    gsIs: { byActor: { pk: 'actorId', sk: 'createdAt' } },
  },
  Tag: { pk: 'personId', sk: 'tagName' },
  Note: { pk: 'personId', sk: 'noteId' },
  RateLimit: { pk: 'bucketKey', sk: 'windowKey' },
  Session: {
    pk: 'sessionHash',
    gsIs: { personSessions: { pk: 'personId', sk: 'createdAt' } },
  },
  Idempotency: { pk: 'idempotencyKey' },
  SignInToken: { pk: 'tokenHash' },
  VerifyToken: { pk: 'tokenHash' },
  ScheduleGuard: { pk: 'personId', sk: 'kind' },
  Settings: { pk: 'key' },
  Template: { pk: 'templateId' },
  // Phase 3 schema seam (§5, §16): tables exist, no UI until Phase 3.
  ConsentGrant: { pk: 'personId', sk: 'purpose' },
  BackgroundCheck: { pk: 'personId', sk: 'checkId' },
  // Dev-only: what stub providers "sent" (rendered at /dev/outbox).
  DevMail: { pk: 'id' },
  // Dead letters (FR-1104 / admin visibility):
  DeadLetter: { pk: 'dlqId' },
};

export const TABLE_NAMES = Object.keys(TABLES);
