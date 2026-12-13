# Table schemas & access patterns

Authoritative key definitions live in `app/store/tables.js`; the physical
CloudFormation (PITR, TTL, GSI projections) lives in `infra/template.yaml`.
Physical names are `${Stage}-<LogicalName>`; the app applies
`DDB_TABLE_PREFIX`. All timestamps are UTC ISO-8601 strings (sortable by
design); period keys are `YYYY-MM` (month), `YYYY-Qn`, or `YYYY`
(America/Chicago calendar — see D-2026-04 in `docs/decisions.md`).

| Table | PK | SK | GSIs | Purpose / access patterns | TTL |
|---|---|---|---|---|---|
| `Person` | `personId` | — | `statusLastActive` (status, lastActiveAt) | Single human identity. GSI serves staff rosters filtered by status. Unique email enforced via `EmailLookup`. Anonymization tombstones in place (FR-1202, §6.3). | — |
| `EmailLookup` | `emailKey` (normalized) | — | — | Conditional-put uniqueness + login lookup (§6.1). Deleted only by anonymization. | — |
| `VolunteerProfile` | `personId` | — | — | 1:1 with approved Person (skills/interests/bio/goal). Read on dashboard/profile. | — |
| `Availability` | `personId` | `availId` | — | Weekday + window rows (wall-time in America/Chicago); Phase 1 stores, matching is Phase 2. | — |
| `Event` | `eventId` | — | `statusStartAt` (status, startAt) | `status=published` + startAt range = public events list (FR-402). | — |
| `Shift` | `shiftId` | — | `eventShifts` (eventId, startAt); `upcoming` (upcomingKey='U', startAt) | Capacity + `confirmedCount` atomic counter + `waitlistEpoch` (§7.3). `upcoming` drives reminders + reconciler window scans. | — |
| `Signup` | `shiftId` | `personId` | `personSignups` (personId, shiftStartAt) | Live signup (confirmed/waitlisted/no_show/completed); cancels **delete** the row (history in `SignupEvent`). PK+SK gives "one live signup per (shift, person)" by construction (FR-501). GSI serves "my signups" + overlap checks (FR-504). | — |
| `SignupEvent` | `shiftId` | `personEvent` (`personId#ts`) | `personHistory` (personId, personEvent) | Append-only audit of signup lifecycle transitions; personal data export reads the history GSI. | — |
| `Outbox` | `dedupeKey` (`channel:purpose:businessId`) | — | `byStatus` (status, createdAt) — ALL projection | Transactional outbox (§8). Dedupe key makes enqueues idempotent; dispatcher polls `status=pending`. Terminal states: sent / failed / skipped. | — |
| `MessageLog` | `personId` | `channelStamp` (`channel#iso`) | — | Every outbound message + outcome (FR-706). Query per person for the data export. | — |
| `HourTotals` | `period` | `subjectId` (`person:<id>` / `event:<id>`) | — | Precomputed rollups, month keys; quarter/year = bounded sums (§13, D-2026-04). Updated only via atomic `ADD` inside attendance transactions (§6.1). | — |
| `AuditEvent` | `auditId` | — | `byActor` (actorId, createdAt) | Post-commit audit writes (FR-1103, §6.2); PII-scrubbed snapshots. | — |
| `Tag` | `personId` | `tagName` | — | Simple labels (admin). | — |
| `Note` | `personId` | `noteId` | — | Staff notes; scrubbed on anonymization. | — |
| `Session` | `sessionHash` (sha256 of cookie token) | — | `personSessions` (personId, createdAt) | App-owned revocable sessions (§9.3). Cookie carries the raw id; hash at rest. Force sign-out / anonymize deletes via GSI. | `expiresAt` |
| `SignInToken` | `tokenHash` | — | — | Single-use magic-link tokens (≤15 min, §6). | `expiresAt` |
| `VerifyToken` | `tokenHash` | — | — | Email/phone verification & changes (24 h). | `expiresAt` |
| `RateLimit` | `bucketKey` (sha256-prefixed key, no raw PII) | `windowKey` | — | Fixed-window counters (NFR-19). | `expiresAt` |
| `Idempotency` | `idempotencyKey` | — | — | Check-in replay protection (FR-806 idempotency support): marker stored first with `not_exists`; replays return the saved result. | `expiresAt` (30 d) |
| `ScheduleGuard` | `personId` | `kind` ('v') | — | Version-checked guard row making the FR-504 overlap read-check-act race-safe (D-2026-01). | — |
| `Settings` | `key` | — | — | Live flags `flag:<NAME>` (FR-1104, read at decision time) + org settings. | — |
| `Template` | `templateId` | — | — | Admin-editable notification templates (FR-707) overriding code defaults; `{vars}` rendering. | — |
| `ConsentGrant` | `personId` | `purpose` | — | Phase 3 seam (§5, §16): schema only, no UI. | — |
| `BackgroundCheck` | `personId` | `checkId` | — | Phase 3 seam; result codes only; never SSN/DOB (§10.6, NFR-14). | — |
| `DevMail` | `id` | — | — | Dev-only stub-provider mailbox (`/dev/outbox`). Never created in prod runs. | — |
| `DeadLetter` | `dlqId` | — | — | Outbox rows that failed 3 dispatch attempts (§8); admin-visible. | — |

## Invariants that live in keys, not code

- `EmailLookup` PK: one Person per normalized email (conditional put).
- `Signup` composite PK: at most one live signup per (shift, person) —
  cancellation deletes, history lives in `SignupEvent`.
- `Outbox.dedupeKey`: business-event-level idempotency for notifications
  (a rolled-back transaction cannot send; a retried transaction cannot
  double-send, §8).
- `HourTotals` key = (period, subjectId): reports read bounded key sets and
  never scan raw signups (§13).
- Ephemera (sessions, tokens, rate buckets) carry `expiresAt` + DynamoDB TTL.
