# ArtRush MN Volunteer Management — Architecture

## Document Control

| Field | Value |
|---|---|
| Version | 0.2.0 |
| Status | Proposed — pending ArtRush MN approval |
| Owner | ArtRush MN |
| Audience | AI code generators and/or volunteer developers |
| Related | `REQUIREMENTS.md` (master requirements), `FUNCTIONAL-REQUIREMENTS.md` (FR IDs), `NON-FUNCTIONAL-REQUIREMENTS.md` (NFR IDs), `ARTRUSHMN.md` |

**v0.2.0 supersedes the v0.1 proposal (Django + PostgreSQL on a small VM),** which assumed an
open-minded stack choice. The owner added binding constraints `REQUIREMENTS.md` TR-01 (JavaScript),
TR-02 (AWS), TR-03 (serverless preferred). This version implements those constraints. The *logic*
design from v0.1 — outbox pattern, precomputed rollups, tombstone anonymization, per-shift
serialization — carries over unchanged; only the substrate moved.

This document MUST NOT add scope. If an architectural element does not serve a numbered requirement,
it does not belong here.

## 1. Summary

One JavaScript (Node.js) web application, server-rendered, deployed as Lambda functions behind API
Gateway HTTP API and CloudFront. DynamoDB is the primary store, using conditional writes and
transactions to keep the capacity and waitlist invariants atomic. DynamoDB Streams drive outbound
email and SMS; EventBridge Scheduler drives timed jobs; Amazon Cognito provides passwordless sign-in.
Infrastructure is defined in code and deployed with one command.

| Decision | Choice | Requirement it serves |
|---|---|---|
| Architecture style | Modular monolith compiled to Lambda functions | NFR-05, NFR-24, single maintainer |
| Language / runtime | JavaScript on Node.js 22 LTS | TR-01 |
| Compute | AWS Lambda behind API Gateway HTTP API + CloudFront | TR-02, TR-03 |
| Web layer | Express 5 rendering server-side HTML templates (+ htmx for progressive enhancement) | NFR-08, NFR-11 |
| Data store | DynamoDB, one table per aggregate, GSIs per access pattern, PITR on | TR-03, NFR-12 |
| Atomicity | `TransactWriteItems` + conditional writes | §5 capacity/waitlist invariants |
| Auth | Cognito user pool, passwordless email code, groups, TOTP MFA for admins | §6, TR-02 |
| Sessions | Application-owned opaque session records with TTL, revocable per person | §6 revocation |
| Async messaging | Outbox table + DynamoDB Stream → sender Lambda → SES/SNS, DLQ on failure | FR-706, no double-send |
| Timed jobs | EventBridge Scheduler → job Lambda (reminders, reconciler, retention, export) | FR-702/703 |
| Email | Amazon SES | TR-02, §10.2 |
| SMS | Amazon SNS SMS (+ 10DLC registration) | TR-02, §10.3, NFR-21 |
| Infrastructure | SST (AWS CDK underneath) | NFR-24, local dev story |
| Observability | CloudWatch with 30-day retention + metric alarms; optional Sentry free tier | NFR-05 cost control |

## 2. Style Decision

**Chosen: a modular monolith hosted as serverless functions on AWS.** The monolith is a *code*
boundary (one deployable, one schema, one transactional model), not a *process* boundary. The
serverless substrate satisfies the owner's preference and removes the operational burden this
organization cannot carry: patching, OS upgrades, process managers, and a database to babysit.

The objection I raised in v0.1 — that serverless turns transactional invariants into distributed
problems — is answered here rather than waved away:

| Concern | Resolution |
|---|---|
| Capacity check + insert must be atomic | `TransactWriteItems` covering Signup put (with `attribute_not_exists`), Shift counter update (with `confirmed_count < capacity`), and Outbox put. Single commit point. |
| Waitlist promotion must not double-promote | Promotion happens inside the cancellation transaction, guarded by a `waitlist_epoch` attribute on the shift item that every promotion attempt must match. |
| Ordering of sends | Ordering only matters per shift; DynamoDB Streams preserve per-item ordering, and per-person messages use SQS FIFO with `MessageGroupId = person_id` where ordering matters. |
| Reporting needs joins and aggregations | Precomputed rollups (§13). No ad-hoc SQL. |

Tradeoffs accepted, stated honestly:

| Tradeoff | Gain | Cost |
|---|---|---|
| Lambda | No servers to patch, scales to zero, likely the cheapest possible bill here | Cold starts on the first request after idle (NFR-25); mitigated with a small bundle |
| DynamoDB | Zero DB ops, built-in PITR, atomic primitives | No SQL, no joins, every report needs a designed access path (§13) |
| AWS services | Managed auth, email, SMS, scheduling, backups | More moving parts to learn; SES and 10DLC have external approval lead times (§10) |
| Cognito | No hand-rolled crypto, TOTP MFA free, groups | Email-OTP flow has quirks; a fallback design exists (§9.4) |

Alternatives rejected, all still on AWS:

| Alternative | Why rejected |
|---|---|
| ECS/Fargate or EC2 | Always-on cost and patching with no offsetting benefit at this traffic level. |
| Aurora Serverless v2 | Practical floor of roughly $240/mo blows NFR-05 on day one. |
| RDS Postgres (non-serverless) | The designated escape hatch (§18), not the default under TR-03. |
| Step Functions | Orchestration cost and complexity for flows a transaction and a stream can express. |
| Amplify + a React SPA | Breaks the server-rendered/accessibility posture and doubles the surface area for no benefit. |
| API Gateway REST API | HTTP API is cheaper and has no reason not to be used here. |

## 3. Concrete Stack

| Concern | Choice | Notes |
|---|---|---|
| Runtime | Node.js 22 LTS | TR-01; current support window keeps this boring for years. |
| Language | JavaScript (ESM). TypeScript MAY be used if output stays plain JS | TR-01. Pick one and do not mix. |
| Web framework | Express 5 | Server-rendered HTML, middleware model, near-universal LLM familiarity. |
| Lambda adapter | `@vendia/serverless-express` (or `aws-serverless-express`) | Keeps one Express app runnable with `node server.js` locally — required by §13 local-dev rule. |
| Templating | EJS templates + partials | No build step for views. |
| Interactivity | htmx, vendored locally | Third-party CDN scripts are prohibited (§13 MUST NOT, PII). |
| CSS | Tailwind standalone CLI, compiled offline, committed as static CSS | No `node_modules` in the deploy bundle, no build server. |
| Validation | Zod schemas at the boundary | Fail closed; single validation source for forms and API-shaped inputs. |
| IDs | ULID (sortable, collision-free, no auto-increment needed) | DynamoDB has no sequences. |
| Dates | Luxon; store UTC ISO-8601; display `America/Chicago` | DST is the most likely silent defect (§15). |
| Data access | AWS SDK v3, modular clients; repository layer per aggregate | The repository layer is what keeps §18 realistic. |
| Secrets | SSM Parameter Store `SecureString` | Cheaper than Secrets Manager at this scale. |
| Error tracking | Sentry free tier, optional | Scrub PII before send. |
| Testing | Vitest; DynamoDB Local (Docker) for integration | §15. |
| Bundling | esbuild via SST | Small bundles matter for cold starts (NFR-25). |
| Dependencies | Keep the count small; each new one needs a one-line justification in `docs/decisions.md` | Counters LLM feature creep. |

## 4. Deployment Topology

```mermaid
graph TD
    CANVA["Canva site artrushmn.org"] -->|"plain HTTPS link"| CF["CloudFront"]
    PHONE["Volunteer browser / phone"] --> CF
    CF --> APG["API Gateway HTTP API"]
    APG -->|validate JWT| COG["Cognito user pool"]
    APG --> WEB["Lambda: web handler (Express, server-rendered)"]
    WEB --> DDB[("DynamoDB tables")]
    WEB --> SES["Amazon SES"]
    SES -.->|"bounce / complaint"| SNSI["SNS notifications"]
    SNSI --> APG
    DDB -->|DynamoDB Stream| SEND["Lambda: message sender"]
    SEND --> SNS["Amazon SNS SMS"]
    SEND --> SES
    SNS -.->|"STOP / START / HELP"| APG
    SCH["EventBridge Scheduler"] --> JOB["Lambda: jobs — reminders, reconciler, rollups, retention, export"]
    JOB --> DDB
    JOB --> S3[("S3: monthly full export")]
    WEB --> CW["CloudWatch logs + alarms"]
    DDB --> PITR["Continuous PITR (35-day window)"]
```

- **Two Lambda functions, not a service mesh:** `web` (all HTTP) and `jobs` (scheduled and stream
  invocations, one codebase). Routes/handlers live in the same repo, deployed as one artifact.
- **Static assets go to CloudFront** pointing at S3; application HTML through API Gateway.
- **Environments:** `dev` runs with SST's local runtime plus DynamoDB Local and stub providers — no
  AWS account, no credentials, no network (§13). `production` is the only deployed environment;
  staging is optional and should be skipped until there is a reason to pay for it.
- **Cold starts:** keep the bundle under ~5 MB and avoid top-level AWS client construction. If p95
  still suffers under NFR-25, provisioned concurrency is available but is the last resort, not the
  first move.

## 5. Module Map

```
volunteer-app/
  app/
    server.js              Express app (runs standalone locally and in Lambda)
    routes/                public/, dashboard/, coordinator/, admin/, checkin/, webhooks/
    views/                 EJS templates + partials
    lib/                   auth, sessions, validation, csrf, logging, dates, csv, ics
    domain/                people/, catalog/, scheduling/, attendance/, reporting/, privacy/
    ports/                 emailPort.js, smsPort.js, clockPort.js   (interfaces + docs)
    adapters/              sesEmail.js, snsSms.js, stubEmail.js, stubSms.js, systemClock.js
  infra/                   SST stack definitions
  tables/                  schema + access-pattern notes per table
  seed/                    admin user, demo event, 5 volunteers
  tests/
  docs/decisions.md
```

Dependency direction: `domain` never imports `adapters`; routes and jobs resolve adapters through
`ports`. `reporting` reads rollup tables and never scans raw signups. `privacy` is the only module
allowed to mutate PII destructively, and it always writes an `AuditEvent` alongside. This is what
makes provider swaps (NFR-22) and the §18 escape hatch safe.

## 6. Data Architecture

One table per aggregate. Separate tables beat a clever single-table design here: access patterns are
few and obvious, and readability for a part-time maintainer and an LLM outranks latency micro-
optimizations. Every table has PITR enabled and TTL where rows are ephemeral.

| Table | Partition key | Sort key | GSI | Why |
|---|---|---|---|---|
| `Person` | `personId` | — | `emailKey` (normalized email) → dedupe/login lookup; `statusLastActive` → inactive sweeps, retention (NFR-13) | Identity record; tombstone target (§6.3) |
| `VolunteerProfile` | `personId` | — | — | 1:1 with approved person |
| `Availability` | `personId` | `availId` | `skillMatches` | FR-302, Phase 2 matching |
| `Event` | `eventId` | — | `statusStartAt` → public event list | FR-402 draft/published |
| `Shift` | `shiftId` | — | `eventStartAt` → shifts of an event; `upcoming` → reminder scan | Holds `capacity` and `confirmedCount` (atomic counter) and `waitlistEpoch` (§7.3) |
| `Signup` | `shiftId` | `personId` | `personStartAt` (`personId`-prefixed) → volunteer dashboard, conflict check | Co-locating by shift keeps capacity reads local; natural key enforces "one live signup per person+shift" |
| `SignupEvent` | `shiftId` | `personId#timestamp` | `personEvent` | FR-503 cancellation history, no-show trail |
| `Outbox` | `dedupeKey` | — | `pendingByTime` | Idempotent send queue (§8) |
| `MessageLog` | `personId` | `channel#timestamp` | — | FR-706 delivery trail |
| `HourTotals` | `period` (`2026-Q1`) | `subjectId` (`person:`/`event:` prefix) | — | Precomputed rollups (§13) |
| `AuditEvent` | `auditId` (ULID) | — | `actor`, `target` | FR-1103 |
| `ConsentGrant`, `BackgroundCheck` | `personId` | `purpose` / `checkId` | — | Phase 3 seam (§16) |
| `Tag`, `Note` | `personId` | `tagId` / `noteId` | `tagName` | Cohorts, private notes |
| `RateLimit` | `bucketKey` (email/IP/actor) | `windowKey` | — | NFR-19 with TTL, no Redis |
| `Session` | `sessionId` (hash) | — | `personId` → revoke all sessions for a person | §6 revocation |
| `Idempotency` | `idempotencyKey` | — | — | FR-806 replay safety |

### 6.1 Invariants, and how they are enforced

| Invariant | Mechanism | Requirement |
|---|---|---|
| Unique normalized email | Conditional put on the email-lookup item (`attribute_not_exists`), plus read-before-write in the form | FR-101, FR-106 |
| One live signup per person+shift | Natural key `(shiftId, personId)`. On cancellation the live item is deleted and history is written to `SignupEvent`, so the key is free for re-registration while history survives | FR-503 |
| No overbooking | `TransactWriteItems`: Signup put with `attribute_not_exists`; Shift update `ADD confirmedCount 1` with condition `confirmedCount < capacity`; Outbox put with `attribute_not_exists`. Any condition failure aborts the whole thing | §5 |
| No double-booking overlaps | Optimistic guard item on `ScheduleGuard(personId, dayKey)` with a `version` attribute; on conflict, retry up to 3 times and surface a friendly message. DynamoDB conditions cannot express time-range overlap, so this is a version-checked guard — see §17 | FR-504 |
| Reminders never double-send | Unique `dedupeKey` conditional write in the same transaction that creates the signup or advances the reminder row | FR-702, FR-706 |
| Waitlist promotion happens once | `waitlistEpoch` optimistic condition inside the cancellation transaction (§7.3) | FR-502 |
| Hours are never recomputed | `actualHours` written at check-out; rollup row updated in the same transaction | FR-804, FR-1001 |
| Every privileged change auditable | Audit write paired with the mutation; see §6.2 for the transaction-size caveat | FR-1103 |
| Anonymization preserves hour totals | Tombstone update on `Person`; `Signup` keeps its `personId` | FR-1202 |

### 6.2 The four-item transaction ceiling

`TransactWriteItems` accepts at most 4 item operations. The signup path uses exactly 3 (Signup, Shift,
Outbox), leaving no room for the audit row in the same commit. Resolution: audit is written
immediately **after** commit, and the reconciler job (§8) repairs any gap created by a crash between
commit and audit write. Do not solve this by silently dropping the outbox row; the outbox is the
correctness-critical item and the audit row is the forensic one. Any design that needs 5+ atomic
operations is a signal to re-slice the transaction, and MUST get a decision record.

### 6.3 Anonymization (FR-1202)

Hard `DELETE` is prohibited by test. `privacy.anonymizePerson(personId)` updates the `Person` item to
`firstName = '[deleted volunteer]'`, clears `lastName`, replaces `emailKey` with
`anon-<personId>@invalid.local`, nulls `phone` and `emailVerifiedAt`, clears profile/bio/notes, and
writes an `AuditEvent`. Signups, hour rows, and rollups keep referencing the tombstone, so
"hours this quarter" stays stable across time while no PII remains. This is the single supported
deletion path.

## 7. Key Flow Designs

### 7.1 Passwordless sign-in

```mermaid
sequenceDiagram
    participant B as Browser
    participant W as Web Lambda
    participant C as Cognito
    participant E as SES
    participant D as DynamoDB
    B->>W: POST /signin/send {email}
    W->>W: rate limit (RateLimit table, TTL)
    W->>C: issue sign-in code
    C->>E: deliver code email
    W-->>B: 200 "Check your email" (identical if email unknown)
    B->>W: POST /signin/verify {email, code}
    W->>C: confirm code -> ID/access token with groups
    W->>D: create Session row (hashed id, TTL 7d volunteers / 12h staff)
    W-->>B: HttpOnly Secure SameSite=Lax session cookie + CSRF token
```

The identical response for unknown emails prevents volunteer enumeration (§6). API Gateway validates
the Cognito JWT for protected routes; role checks remain in application middleware (§9). Because the
UI is HTML forms using cookies rather than `Authorization` headers, the app exchanges Cognito tokens
for its own **opaque session record** (§6 `Session` table), which gives two things Cognito alone does
not: sign-out-everywhere (§6) and CSRF control via a double-submit token paired with the session.

### 7.2 Signup with capacity

In one `TransactWriteItems`: put `Signup(shiftId, personId)` with `attribute_not_exists`;
update `Shift(shiftId)` `ADD confirmedCount 1` conditioned on `confirmedCount < capacity`; put
`Outbox(dedupeKey = signup:<signupId>:confirm)` with `attribute_not_exists`. Commit succeeds or
nothing changes. If the capacity condition fails, re-read the shift, insert as `waitlisted`, and
enqueue a waitlist-acknowledgement message. Two volunteers racing for one slot can never both be
confirmed, because DynamoDB evaluates the condition against committed state inside the transaction.

### 7.3 Waitlist promotion

Inside the cancellation transaction: delete the live `Signup` (history goes to `SignupEvent`),
`ADD confirmedCount -1` on the shift, and — if a waitlisted signup exists (found by a GSI query on
`upcoming` before the transaction) — promote it. The promotion update must match
`waitlistEpoch == <read value>` and `SET waitlistEpoch = <new value>`. Two concurrent cancellations
therefore cannot both promote the same volunteer; the loser reads the new epoch and re-runs. A
reconciler job scans for shifts whose `confirmedCount < capacity` with a non-empty waitlist as a
safety net for transactions interrupted by a crash.

### 7.4 Check-in on a flaky connection (FR-806)

- Check-in is an HTML form POST, not an XHR, so it works with JavaScript disabled.
- Each form carries a client-generated idempotency key. The handler writes
  `Idempotency(key)` with `attribute_not_exists`; a replayed key returns the stored outcome, so
  "did that save?" can be answered by pressing the button again safely.
- `checkedInAt` and `actualHours` are written immediately; nothing is buffered in the browser.
  Offline write queues create reconciliation bugs nobody here can debug, so they are out of scope.
- Roster pages are cached for 20 seconds to reduce load on a weak signal, and coordinators print a
  paper roster CSV as the documented manual fallback.

## 8. Notification Pipeline

The outbox pattern is what makes FR-706 structural rather than aspirational.

- **Enqueue:** the domain transaction inserts an `Outbox` row keyed by `dedupeKey`
  (`channel:purpose:businessId`). A rolled-back transaction cannot send; a retried transaction cannot
  double-send, because the `attribute_not_exists` condition fails the second time.
- **Dispatch:** a DynamoDB Stream trigger invokes the sender Lambda. Consent flags, quiet hours
  (FR-705), and channel kill switches (§11) are re-evaluated **at send time**, so an opt-out between
  enqueue and dispatch is always honored (FR-704).
- **Failure:** async invocation with retries and exponential backoff, then a redrive-policy DLQ. An
  alarm fires when DLQ depth > 0. Dead letters are visible in the admin UI (FR-905).
- **Reminders:** the reminders job scans the `upcoming` GSI for shifts starting in the reminder
  window rather than maintaining far-future per-signup timers. Each emitted message gets
  `dedupeKey = signup:<id>:reminder-48h`, so a re-run is a no-op. Rows that fall outside 08:00–20:00
  `America/Chicago` are deferred to the next 08:00 boundary, never dropped.
- **Inbound STOP/START/HELP:** SNS subscription → webhook handler normalizes the number, flips
  `smsOptIn` with timestamp, writes `AuditEvent`, and returns success fast. It must never throw, or
  provider retries will storm the app.
- **Bounces/complaints:** SES → SNS → handler marks the contact invalid and alerts an admin (§10.2).
- **Broadcasts:** fan out to per-recipient outbox rows keyed
  `{communicationId}:{personId}`, so a partial broadcast resumes without double-sending (FR-903–905).

## 9. Authentication & Authorization

### 9.1 Cognito configuration
User pool with email-only passwordless sign-in (verification code as the auth flow), no passwords
anywhere. Groups: `volunteer`, `coordinator`, `admin`. TOTP MFA required for `admin` (SHOULD Phase 1 →
MUST Phase 2 per §6). Sign-up into the pool happens server-side during approval (FR-104), so
volunteers cannot self-escalate by pre-registering.

### 9.2 Authorization
API Gateway's Cognito authorizer proves authentication only. A middleware layer then checks role on
every privileged route, and roster/report reads are scoped by role. A test asserts anonymous,
volunteer, and coordinator sessions each receive 403/404 on every privileged route, so route hiding
can never quietly become the actual control (§6).

### 9.3 Sessions and revocation
Opaque session ids (hashed at rest) in DynamoDB with TTL; rotation on sign-in; `HttpOnly`, `Secure`,
`SameSite=Lax`; CSRF double-submit token bound to the session. Admin revocation = delete a person's
session rows via the `personId` GSI, plus a Cognito global sign-out. Both are recorded in
`AuditEvent`.

### 9.4 If Cognito email-OTP misbehaves
The fallback is application-issued single-use codes stored hashed in DynamoDB with TTL, reusing the
same `Session` and rate-limit machinery. It is a decision-recorded deviation, not a parallel path —
keeping two auth systems running would be worse than either one alone.

## 10. Integration Architecture

### 10.1 Port and adapter shape

```js
// ports/emailPort.js  (documentation-only interface; JavaScript, per TR-01)
export default {
  async send({ to, subject, html, text, tags }) { /* -> { providerId } | { error } */ },
  async status(providerId) { /* -> { state, detail } */ },
}
```

Implementations: `sesEmail`, `snsSms`, and `stubEmail` / `stubSms` that write to a `DevOutbox` table
and render it at `/dev/outbox`. Adapters never contain business rules and never import `domain`.
Selection is env-driven (§11), which is what makes FR-1104 kill switches and a future provider swap
boring.

### 10.2 Canva (§10.1 in requirements)
Routes: `/volunteer/apply`, `/events`, `/events/<id>`, `/dashboard`, plus `/checkin/<shiftCode>` for
QR kiosks (FR-803). All public routes are auth-free and tolerate missing query params. `?source=` and
`?ref=` are stored for attribution only and are never read by authorization code; a test asserts a
forged `?role=admin` changes nothing. Every page renders ArtRush MN branding and a link back to
`https://artrushmn.org`, since Canva opens links in a new tab and the app is then the whole
experience. No third-party analytics or embeds that could receive volunteer PII (§13 MUST NOT).

### 10.3 AWS services with external lead times
These are schedule risks, not code risks, and both belong in Phase 1 even with SMS disabled:

| Item | Lead time | Blocking |
|---|---|---|
| SES verified domain (SPF/DKIM/DMARC) | Hours | All email |
| SES **production access** (leaving the sandbox) | Days, human review | Launch: without it, email reaches only verified addresses |
| SNS origination ID + A2P 10DLC brand and campaign registration | Days–weeks, fees | All Phase 2 SMS |

### 10.4 Zero-credential local development
Default dev config uses DynamoDB Local, `stubEmail`, `stubSms`, a system clock port with a fake
variant for DST tests, and a seed script. Consequence: the app runs, and every acceptance scenario in
`REQUIREMENTS.md` §8 is exercisable, with no AWS account, credentials, or network. This is the single
highest-value choice in this document for an LLM-driven build.

### 10.5 Calendar, spreadsheets, background checks
`.ics` generated per shift/event (FR-405). CSV exports streamed with a UTF-8 BOM (FR-1002). Optional
nightly push to Google Sheets is a Phase 2 convenience, never a dependency. Background checks:
`ConsentGrant` and `BackgroundCheck` tables exist from Phase 1 with a provider port; Phase 3 adds the
adapter and an eligibility gate. Result codes only — never full reports, and never SSN/DOB/government
ID in Phases 1–2 (§10.6, NFR-14).

## 11. Configuration & Feature Flags

| Variable / flag | Purpose | Phase 1 default |
|---|---|---|
| `AWS_REGION` | All regions consistent | `us-east-1` (verify SES/SNS availability before locking in) |
| `EMAIL_PROVIDER` | `ses` \| `stub` | `stub` in dev, `ses` in prod |
| `EMAIL_CHANNEL_ENABLED` | FR-1104 kill switch | true |
| `SMS_PROVIDER` | `sns` \| `stub` | `stub` |
| `SMS_CHANNEL_ENABLED` | FR-1104 kill switch | **false** |
| `REMINDERS_ENABLED` | Job kill switch | true |
| `BACKGROUNDCHECKS_ENABLED` | Phase 3 gate (schema present, UI absent) | false |
| `TOTP_ENFORCED` | Admin second factor | false (Phase 1) |
| `RETENTION_YEARS` | NFR-13 | 3 |
| `SES_FROM_ADDRESS`, `SES_FROM_NAME`, `SMS_FROM_NUMBER` | Sender identity | required in prod |
| `LOG_LEVEL` | CloudWatch cost control | `info` |

Flags are read at decision time (never cached at cold start), so FR-1104's "disable without redeploy"
holds and a killed channel stays killed.

## 12. Security & Privacy Architecture

- **TLS/HSTS** at CloudFront with an ACM certificate; `X-Frame-Options: DENY`; strict CSP allowing only
  first-party assets, which doubles as PII protection by making injected third-party scripts
  non-executable.
- **Cookies:** `HttpOnly`, `Secure`, `SameSite=Lax`; CSRF double-submit on all state-changing requests;
  session rotation on sign-in.
- **Input:** Zod at every boundary; DynamoDB document client (no string-built operations); EJS
  auto-escaping with raw output forbidden by lint rule (NFR-18).
- **Rate limiting:** `RateLimit` table with TTL and conditional increments (NFR-19). API Gateway
  account-level throttling as a blunt ceiling. A WAF rate-based rule (~$1–2/mo) is added only if abuse
  is actually observed.
- **IAM least privilege:** one execution role per function, scoped to specific table and SES/SNS ARNs;
  no `dynamodb:*`, no `*` resources, no cross-environment access. Human access through IAM Identity
  Center SSO — **long-lived access keys for humans are prohibited** (§13 MUST NOT). Root account MFA
  on, no root access key ever created.
- **Secrets:** SSM Parameter Store `SecureString`; `.env.example` documents every variable.
- **PII in logs:** a logging layer masks emails and phone numbers; request bodies are not logged
  (NFR-20). Sentry `beforeSend` scrubs too.
- **Backups and recovery:** DynamoDB PITR (continuous, 35-day window) plus a scheduled full export to
  S3 in JSON/CSV. **RPO ≈ minutes, RTO ≤ 1 hour** (restore from PITR), which is strictly better than
  the nightly-dump posture in v0.1. The S3 export is also the anti-lock-in artifact (§18, NFR-22).
  Restore drills are monthly and documented.
- **Budget guardrails:** AWS Budgets alarms at $10/mo (informational) and $200/mo (NFR-05 ceiling).
- **Dependencies:** Dependabot monthly, `npm audit` in CI; unpatched high-severity advisories block
  deploy.

## 13. Reporting Design

DynamoDB has no joins, no aggregations, and no ad-hoc SQL, so reports are **precomputed at write time**
rather than computed at read time. This is the direct consequence of TR-03 and must be treated as a
first-class design rule, not an optimization:

- On check-out, the attendance transaction upserts `HourTotals(period, "person:<id>")` and
  `HourTotals(period, "event:<id>")` using atomic `ADD`, where `period` is `2026-Q1` style driven by
  the grant reporting question (§14 open question 8).
- Nightly job recomputes fill-rate and no-show rollups (FR-1004).
- Reports read 1–2 keys and render HTML tables with a "Download CSV" link honoring filters
  (FR-1001, FR-1002). Quarter-to-date hours is a single-key read (FR-1003).
- Rebuild-from-source job recomputes rollups from raw signups, so a rollup bug is fixable rather than
  fatal.
- Exports stream rows directly (FR-1005); a report is considered satisfied only if it can also be
  answered from the monthly S3 export alone (NFR-22).

## 14. Observability & Cost Controls

- Structured JSON logs: request id, actor id (never email), route, duration ms, status, cold-start flag.
- **CloudWatch log retention 30 days.** Log ingestion is one of the two ways a serverless bill
  surprises you; the other is DynamoDB on-demand reads. `LOG_LEVEL=info` in production, debug only via
  a flag.
- Alarms: reminder backlog age > 30 min (silent reminder failure is the failure mode that actually
  hurts events), DLQ depth > 0, elevated 5xx, Lambda throttles/errors, SES bounce rate, SES sending
  still in sandbox, budget thresholds.
- Daily admin digest: signups yesterday, messages sent/failed, dead-letter count, current month AWS
  spend estimate.
- Optional Sentry free tier. X-Ray is off by default (cost without a real need at this scale).

## 15. Testing Strategy

| Layer | Coverage | Notes |
|---|---|---|
| Domain unit | capacity decision, waitlist FIFO, overlap rejection, quiet-hours deferral, hours math, CSV encoding, DST boundaries | Where the real bugs live. |
| Store/integration | conditional writes, transactions, TTL, GSI queries, tombstone preserves hours | Runs against **DynamoDB Local** in CI. |
| Concurrency | two simultaneous signups for one slot → exactly one confirmed; two concurrent cancellations → exactly one promotion | Requires a real transaction engine. |
| Authorization | matrix of role × privileged route expecting 403/404 | Guards §9. |
| Flow | the six acceptance scenarios in `REQUIREMENTS.md` §8 against stub providers | This IS the Phase 1 acceptance gate. |
| Idempotency | replayed check-in key changes nothing | FR-806. |
| Accessibility | automated label/contrast/landmark checks where cheap, plus a recorded manual screen-reader pass | NFR-11. |

CI (GitHub Actions): lint → `npm audit` → unit + integration (DynamoDB Local service container) →
deploy on merge to `main`. Because DynamoDB Local has historically diverged from the managed service
on edge behavior, the suite also runs **once per phase against a real DynamoDB in a dev AWS account**
as an explicit, scheduled pre-phase gate. That extra run is the honest price of TR-03, and the
`aws-sdk-client-mock` library is not a substitute for it.

## 16. Phase Mapping

| Phase | Scope | Notes |
|---|---|---|
| Phase 1 | Everything here except production SMS and enforced admin TOTP. Includes outbox, scheduler, audit, anonymization, rollups, PITR, **SES production access request**, **10DLC registration started** | Build the plumbing early: both notification and privacy machinery are cheap now and expensive later. |
| Phase 2 | `snsSms` + inbound STOP webhook, `TOTP_ENFORCED=true`, `.ics`, availability suggestions, Sheets push | No schema change expected. |
| Phase 3 | Background-check adapter + eligibility gate, optional i18n, optional SSO with the main site | Consent/check tables already exist. |

## 17. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| SES still in sandbox at launch | No volunteer email | Request production access in Phase 1 week 1; "still sandboxed" alarm (§14). |
| 10DLC registration lead time | SMS launch slips | Start in Phase 1 with SMS disabled; budget the fees; open question 12 (§14). |
| Overlap rejection can't be expressed as a DB condition (FR-504) | Rare double-booking | Version-checked guard item with bounded retries, concurrency test, reconciler job, coordinator-visible conflict warning. Accepted residual risk. |
| DynamoDB Local diverges from managed DynamoDB | Tests pass locally, fail in prod | Real-DynamoDB pre-phase run (§15); keep transaction usage narrow (§6.2). |
| No ad-hoc querying | Reporting requests turn into schema work | Precomputed rollups + rebuild job + designed GSI access paths (§13); market-check the escape hatch (§18). |
| DynamoDB is not SQL-portable | Lock-in against NFR-22 | Repository layer, monthly S3 export readable standalone, documented Postgres path (§18). |
| Cold starts on a rural first tap | Perceived slowness | Small bundle, cold-start logging, NFR-25 target; provisioned concurrency only if measured. |
| CloudWatch/DynamoDB cost drift | NFR-05 breach | 30-day retention, `info` logs, Budgets alarms, spend in the daily digest. |
| Single-maintainer bus factor | App rots post-launch | Boring stack, in-repo runbooks, env-driven settings, kill switches. |
| Account ownership ambiguity | Billing/abuse notices reach nobody, or nobody can deploy | Open question 11 (§14) must name an owner before Phase 1 infra. |
| Weak rural connectivity at events | Check-in stalls | HTML POST, idempotent replay, 20s roster cache, printed paper roster fallback. |

## 18. Escape Hatch: When Not Serverless

TR-03 is a preference, so the fallback is defined rather than improvised. If precomputed rollups stop
keeping up (reporting requests routinely need new access paths), or overlap/consistency edge cases stop
being tolerable, move the data store to **RDS PostgreSQL** (a `t4g.micro` instance is roughly $6–12/mo)
while keeping Lambda, API Gateway, SES, SNS, and Cognito unchanged:

- The repository layer per aggregate (§5) is the seam; routes, views, ports, jobs, and infra mostly
  survive.
- The overlap invariant becomes an exclusion constraint and reporting becomes SQL, which removes two
  rows from §17.
- It costs more operational attention (patch windows, backups) than DynamoDB, so the trigger should be
  a *pattern of pain*, not a single query.
- Aurora Serverless v2 stays off the table: its floor breaches NFR-05 by itself.

A decision record must precede this move, and the monthly S3 export is the rehearsal that keeps it
affordable.

## 19. Decision Records Adopted Here

Seed of `docs/decisions.md`; deviations require a new entry with rationale.

1. Modular monolith compiled to Lambda functions — one codebase, one schema, no service ownership
   overhead (NFR-01..04, TR-03).
2. JavaScript on Node.js LTS, Express + EJS + htmx — TR-01, accessibility, and LLM implementability.
3. Server-rendered HTML rather than a SPA — NFR-08, NFR-11, and one maintainer's support surface.
4. DynamoDB over RDS by default — TR-03 plus zero-ops and PITR, with a defined escape hatch (§18).
5. One table per aggregate rather than a single-table design — legibility for a part-time maintainer
   and an LLM beats theoretical latency savings.
6. Capacity enforced with `TransactWriteItems` and conditional writes, not application checks.
7. `waitlistEpoch` optimistic guard for single-promotion (FR-502), with a reconciler as the safety net.
8. Transactional outbox keyed by `dedupeKey` — no send without commit, no double-send on retry (FR-706).
9. Reminders computed by scan from `dedupeKey` idempotency rather than far-future per-signup timers
   (FR-702/703).
10. Cognito passwordless email codes, with an application-owned revocable session table and CSRF token
    — managed identity plus §6 revocation and form safety.
11. Anonymize-in-place tombstones instead of deletes, so grant hour totals stay stable (FR-1202).
12. Precomputed rollups are mandatory, because DynamoDB cannot aggregate (TR-03 consequence, §13).
13. Stub providers, DynamoDB Local, and seeded data as the default dev mode — the app must be fully
    testable with no AWS credentials (§13 local-development rule).
14. Monthly full export to object storage serves double duty as backup and as the anti-lock-in
    artifact (NFR-12, NFR-22).
15. SES production access and 10DLC registration are Phase 1 tasks even with SMS disabled — external
    lead times dominate the schedule, not code.

## 20. Phase 1 Definition of Done

1. `npm install && npm run dev` serves the app with **no AWS credentials and no internet**, and the
   seed data is loaded in ≤ 3 commands.
2. The six acceptance scenarios in `REQUIREMENTS.md` §8 pass as automated tests against stub providers.
3. Concurrency tests prove no overbooking and exactly-one waitlist promotion; overlap test proves
   double-booking is rejected.
4. Authorization matrix passes for anonymous/volunteer/coordinator/admin.
5. Kill switches verified: `EMAIL_CHANNEL_ENABLED=false` stops all outbound email with no code change.
6. Anonymization test proves quarter hour totals are unchanged after anonymizing a volunteer.
7. CSV exports open correctly in Excel (UTF-8 BOM) and contain the requested quarter's hours.
8. PITR enabled on every table; a restore drill is performed and documented; the monthly S3 export job
   has run at least once.
9. SES production access approved and verified by sending from a non-verified address.
10. IAM review: no wildcard resources, no `dynamodb:*`, no human access keys, root MFA on, Budgets
    alarms configured.
11. `docs/` contains setup, deployment, restore, provider-swap, and 10DLC-registration runbooks.
12. A WCAG 2.1 AA manual pass on `/volunteer/apply`, `/events`, `/events/<id>`, and `/dashboard` is
    recorded in `docs/decisions.md`.
13. Measured AWS spend for the production account is ≤ $10/mo and the suite has been run once against
    real DynamoDB.

## 21. Cost Model (estimates — verify current AWS pricing before committing)

| Item | Choice | Monthly at this scale |
|---|---|---|
| Lambda (1M req + 400k GB-s free tier) | ~50k invocations/yr, tiny durations | $0 |
| API Gateway HTTP API (1M req free) | well under the free threshold | $0 |
| CloudFront + ACM (1 TB egress free) | public pages | $0 |
| DynamoDB on-demand (25 GB storage + RCUs/WCUs free tier) | ~5k signups/yr, small items | $0–1 |
| DynamoDB Streams + backups | low event volume | $0–1 |
| Cognito (5,000 MAU free tier) | ~1,000 volunteers | $0 |
| EventBridge Scheduler | a few thousand invocations/yr | $0 |
| SSM Parameter Store | far below paid threshold | $0 |
| SES | ~15k emails/yr at ~$0.10/1,000 | ~$0.15 |
| SNS SMS (when enabled) | ~10k segments/yr at ~$0.008 + 10DLC campaign fee | $1–3 |
| CloudWatch Logs | 30-day retention, `info` level | $0–2 |
| **Phase 1 steady state** | | **~$1–5** |
| **Phase 2 with SMS** | | **~$3–10** |

Comfortably inside NFR-05. Costs that could break it: verbose CloudWatch logs, an accidental
scan-heavy report (missed GSI), a paid DynamoDB feature enabled casually, or SMS broadcasts to 1,000
volunteers — which FR-902 already requires warning on.
