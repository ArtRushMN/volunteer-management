# Decision Log

Ambiguity calls made during the Phase 1 build, per `README.md` ("choose the
simplest option that satisfies the MUST requirements and record the
decision"). Newest first. Referenced by requirement ID (`FR-xxx`, `NFR-xx`)
and by `ARCHITECTURE.md`/`REQUIREMENTS.md` section.

---

## D-2026-18: SES sender identity is environment-only in Phase 1
`app/adapters/sesEmail.js` takes from-address/from-name from
`SES_FROM_ADDRESS`/`SES_FROM_NAME` at adapter creation. The admin Settings
page (`/admin/settings`, FR-1102) also stores `emailFromAddress`/`emailFromName`
rows, but the dispatcher does not read them when sending. **Phase 1.5 gap:**
wire a Settings override into the send path. Simplest option chosen to keep
the adapter stateless (Lambda cold-start safety, §11 "flags read at decision
time" applies to kill switches, not sender identity).

## D-2026-17: Monthly S3 export ships in Phase 1; retention sweep does not
`NFR-12` (monthly full export to object storage) is an explicit Phase 1 NFR
gate (§12), so `app/jobs/index.js#monthlyExport` writes a JSON snapshot of
every table to `s3://<EXPORT_BUCKET>/exports/<date>/<Table>.json`. The
automated retention sweep (`FR-1203`, `NFR-13`) is Phase 2 scope; the EventBridge
schedule invokes `{"job":"export"}` only. `@aws-sdk/client-s3` added as the
one prod-only dependency beyond the §3 stack family for this purpose.

## D-2026-16: STOP/START handling lands in Phase 1 (acceptance-gate override)
`FR-704` (two-way SMS keywords) is nominally Phase 2, but `REQUIREMENTS.md` §8
scenario 6 — the acceptance gate — requires that a STOP is honored instantly
with an audit trail. Implemented inbound-only (`POST /webhooks/sms-inbound`,
STOP/START/HELP/END/UNSUBSCRIBE) while **outbound** SMS stays behind the
disabled `SMS_CHANNEL_ENABLED` flag. Honoring an opt-out never requires the
disabled channel.

## D-2026-15: Raw CloudFormation, not SST
`ARCHITECTURE.md` §4 names SST for the `dev` runtime, but SST could not be
validated in this build environment, and its local runtime would replace (not
complement) the zero-credential in-process store that already satisfies
§10.4. The single deployed artifact is `infra/template.yaml`
(`aws cloudformation deploy`), which provisions exactly the §4 topology:
26 stage-prefixed DynamoDB tables (PITR + TTL + GSIs mirroring
`app/store/tables.js`), web + jobs Lambdas, HTTP API, EventBridge Scheduler,
least-privilege IAM, S3 export bucket, CloudWatch alarms, and a
`AWS::Budgets::Budget` (NFR-05). No SSM, no Cognito, no CloudFront
static bucket in MVP (app serves its own CSS). A future SST or SAM migration
must preserve physical table names `${Stage}-<LogicalName>` (the app applies
`DDB_TABLE_PREFIX`).

## D-2026-14: In-process DynamoDB-shaped store as the local engine
§10.4/§13 require zero-credential local development. Rather than depending on
Docker + DynamoDB Local, `app/store/local.js` implements the same repository
API as `app/store/aws.js` — including attribute conditions, `transactWrite`
with index-aligned `CancellationReasons`, the **4-item transaction ceiling**
(§6.2, enforced as a guard rail), GSIs, and TTL-agnostic keys — backed by
Maps with optional JSON-file persistence (`DATA_DIR`). Same call sites, same
failure semantics in dev and prod; `STORE=dynamodb` switches engines. The
real-service adapter (`aws.js`) is exercised against actual DynamoDB only in
the §15 pre-phase validation run; CI and dev use the emulated engine.

## D-2026-13: Auth = app-issued passwordless magic links (Cognito deferred)
`ARCHITECTURE.md` §9.1 preferred Cognito email-OTP with §9.4 as fallback. The
fallback design is implemented as the **primary** because it is the only one
that runs with zero AWS credentials (§13), keeps one code path in dev/prod,
and satisfies every §6 MUST: single-use tokens (hash at rest, ≤15 min TTL),
session rotation on sign-in, server-side revocation (force sign-out,
anonymization), enumeration-resistant identical responses, and NFR-19
rate limits on both send endpoints. Cognito/SSO with the main site remains a
Phase 3 candidate (`REQUIREMENTS.md` §14 open question stays open).

## D-2026-12: No client JavaScript at all
Plain HTML forms + server-rendered EJS + committed CSS (`app/static/app.css`).
`ARCHITECTURE.md` §2 style rule said server-rendered-first with htmx optional;
htmx was evaluated for FR-501 one-click signup and deemed unnecessary —
progressive-enhancement forms already satisfy it, and dropping client JS
keeps the CSP strict (`script-src 'self'` with nothing of ours to run).
This also satisfies NFR-09/NFR-11 on rural connections. No Tailwind build.

## D-2026-11: Monotonic ULIDs for deterministic ordering
Same-millisecond ULIDs previously tied on `createdAt`, making FIFO waitlist
order (FR-503) and history ordering nondeterministic. `app/lib/ids.js`
increments the random component within a millisecond, and `firstWaitlisted`
sorts by `createdAt` with `signupId` as tiebreak — arrival order is now
total. (DynamoDB `ADD` counters were rejected: they can't encode per-item
order across concurrent writers.)

## D-2026-10: Role-guarded routes render 403 even for anonymous users
§9.2: privileged routes (`/coordinator/*`, `/admin/*`) must deny explicitly;
redirecting anonymous users to `/signin` would let a page exist quietly
behind a login hint and would make the permission matrix testable as a
uniform 403. Self-service routes (`/dashboard`, `/profile`, `/my-data.json`)
still redirect anonymous users to `/signin?next=` (requireAuth) since those
pages belong to the visitor's own account. `requireRole` reads the **live**
Person row per request — demotion or status change revokes access without
waiting for session expiry.

## D-2026-09: Provider webhooks are exempt from CSRF, not from care
SES/SNS/SMS providers cannot send per-session tokens. `/webhooks/*` are
mounted before the CSRF middleware (`app/server.js`), shape-validated,
idempotent, and side-effect-minimal (mark-invalid + enqueue alert; STOP
keyword only flips a flag the user themselves owns). Threat model: an
attacker POSTing a fake bounce can mark a contact invalid (reversible by an
admin; loudly audited); that is accepted for MVP in exchange for provider
integration reality.

## D-2026-08: emailOptIn gates non-transactional email only
FR-702/FR-704: the `emailOptIn` preference (unchecked = no marketing-ish
mail) gates **reminders**; the transactional set is fixed at: `verify_email`,
`email_change`, `phone_change`, `welcome`, `rejected`, `signin_notice`,
`signup_confirm`, `signup_cancel`, `waitlist_add`, `waitlist_promote`,
`assigned`, `bounce_alert`. Consent (FR-101 `consentAt`) is separate from
preference. Kill switches + consent are re-checked at dispatch time, and a
killed send is terminal (`skipped`), never resurrected.

## D-2026-07: Phone changes re-verify via the account email
FR-201 phone change needs confirmation of the new number; outbound SMS is
disabled in Phase 1. Simplest MUST-satisfying option: the change is confirmed
by a signed link sent to the person's **email** (`phone_change`
`VerifyToken`), pending value stored until confirmed. When SMS ships in
Phase 2, an SMS-code path can replace it without schema change.

## D-2026-06: Shift capacity cannot fall below the confirmed headcount
FR-401 editing MUST NOT strand volunteers. Phase 1 rule: `updateShift`
rejects `capacity < confirmedCount` (error `capacity_below_confirmed`, min
reported) and clamps to ≥1. The full FR-404 flow (reduce with automatic
waitlist-notify-and-reassign) is Phase 2.

## D-2026-05: Hours commit at check-in; rollups only ever move by delta
`FR-801/804` + §6.1: check-in atomically stores `actualHours` (default =
scheduled hours) and `HourTotals` rows `ADD` the amount in the same
transaction; checkout applies the delta (`actualHours` adjustment) as an
`ADD` of `new − old`; no-show commits nothing; undo removes exactly what
check-in committed. Hours are **never** recomputed from timestamps except by
the explicit `rebuildHourRollups` safety net (which recomputes from stored
`actualHours`, not wall-clock).

## D-2026-04: Month-keyed hour rollups (quarter = sum of months)
`ARCHITECTURE.md` §13 sketched `HourTotals.period` as `2026-Q1`. MVP keys
rollups by calendar **month** (`2026-03`) in America/Chicago; quarter
(`2026-Q1`) and year (`2026`) reports are the bounded sum of 3 or 12 keys.
Rationale: check-in commits land in exactly one month bucket regardless of
quarter boundaries; report reads stay bounded key lookups (never scans,
§13); the rebuild job groups by `monthPeriod(shiftStartAt)`. FR-1001's
"by month/quarter/year" groupings all derive from the same rows.

## D-2026-03: Post-commit writes for history, audit, and cancel-ack
§6.2's 4-item `transactWrite` ceiling is fully consumed by signup
(Signup + Shift + Outbox + ScheduleGuard) and cancel-with-promotion
(delete + Shift-epoch + promoted-Signup + Outbox). So: `SignupEvent`
history rows and `AuditEvent` rows are written **after** commit (accept: an
audit gap is recoverable by reconciler; an overbook or double-promotion is
not). The self-cancel acknowledgment email (`signup_cancel`) rides inside
the transaction when there is no promotion, and is enqueued post-commit
(deduped by `not_exists` on `dedupeKey`) when there is one.

## D-2026-02: Waitlist promotion inside the cancel transaction, epoch-guarded
FR-503: "cancel frees a seat and promotes exactly one." Promotion is part of
the cancellation transaction: `Shift.waitlistEpoch` is condition-checked and
incremented, `firstWaitlisted` (FIFO, D-2026-11) is flipped to `confirmed`,
and the `waitlist_promote` Outbox row is written — all-or-nothing.
Concurrent cancels re-read the epoch and retry, so each freed seat promotes
at most one, and no seat promotes twice. A background reconciler
(`reconcileWaitlists`) is the safety net for crashes between commit and
promotion (it performs the same guarded promotion).

## D-2026-01: No-overbooking is enforced by conditional `ADD`, not read-check
FR-502 / §7.2: the confirmed-count increment is a `Shift` update `ADD
confirmedCount` conditioned on `confirmedCount < capacity` inside the
transaction that creates the Signup; a failed capacity condition is not an
error — it is the waitlist branch (3-item transaction). A second guard
(`ScheduleGuard` row with a version check) makes the FR-504 overlap
read-check-act race-safe the only way DynamoDB can: version-checked
conditional write on a per-person guard row.

---

### Assumptions recorded (from `REQUIREMENTS.md` §14 open questions)

- **Grant reports:** quarter and year totals are sums of month rollups
  (D-2026-04); no separate per-quarter storage.
- **One location / one org:** single ArtRush MN location; no location
  column or filtering (FR-106's "multiple venues" assumption unused).
- **Language:** English only (multilingual is Phase 3).
- **Ages:** adults only; no youth/volunteer minor consent flows.
- **Canva attribution:** `?source=`/`?ref=` are stored on Person for
  attribution only and are never read by authorization or matching code.
- **Time zone:** all display and period bucketing in America/Chicago; all
  storage in UTC ISO-8601 (§11).
