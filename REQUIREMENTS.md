# ArtRush MN Volunteer Management Application — Requirements

## Document Control

| Field | Value |
|---|---|
| Version | 0.1.0 (draft) |
| Status | Draft for review |
| Owner | ArtRush MN |
| Audience | AI code generators and/or volunteer developers |
| Related | `FUNCTIONAL-REQUIREMENTS.md`, `NON-FUNCTIONAL-REQUIREMENTS.md`, `ARCHITECTURE.md` (build plan), `ARTRUSHMN.md` (organizational profile) |

### How to use this document

The intended implementer is an LLM. Rules of engagement:

- **This document is the master for scope, roles, the data model, authentication, integrations, phasing,
  and platform constraints.** Requirement detail is split by kind:
  - **`FUNCTIONAL-REQUIREMENTS.md`** — what the system does (`FR-1xx`–`FR-12xx`), formerly §7.
  - **`NON-FUNCTIONAL-REQUIREMENTS.md`** — how well it must do it (`NFR-01`–`NFR-25`), formerly §9.
  Sections are referenced by ID, never by the document that currently holds them, so IDs are permanent
  and MUST NOT be renumbered.
- **MUST / MUST NOT / SHOULD / MAY** carry their RFC 2119 meaning. Priority order is MUST → SHOULD → MAY.
- Implement **Phase 1** first. Do not build MAY-level features unless explicitly asked.
- When a requirement is ambiguous, choose the simplest option that satisfies the MUST and record the decision in `docs/decisions.md`.
- Do not add features, frameworks, or dependencies not justified by this document.
- Do not invent data fields beyond the schema in §5 unless a compliance rule requires them.

## 1. Context

ArtRush MN is a 501(c)(3) nonprofit developing a community arts and cultural hub at Iron Horse Arts in Rush City, rural East Central Minnesota. It runs exhibitions, workshops, music and cultural events, and community gatherings.

Today, volunteer coordination is manual (email, phone, paper sign-up sheets). This project replaces that with a single web application for recruiting, scheduling, reminding, checking in, and reporting on volunteers.

Operational reality that shapes every requirement:

- No dedicated engineering staff. Maintenance is done by one technical volunteer, possibly assisted by an LLM.
- Coordinators are volunteers with low technical comfort.
- Volunteers use personal phones, often on weak rural cellular connections.
- Budget is small and recurring costs are the main constraint.

## 2. Goals & Success Metrics

| Goal | Metric | Target |
|---|---|---|
| One source of truth | Volunteers managed outside the app | 0 |
| Reduce admin work | Coordinator hours/month spent on scheduling & reminders | -50% within 6 months |
| Make signing up trivial | Time from Canva link click to completed signup | ≤ 60 seconds |
| Improve reliability | Show rate against confirmed signups | ≤ 20% |
| Grant-ready reporting | Time to produce volunteer hours by quarter | ≤ 5 minutes |
| Affordability | Total recurring monthly cost | ≤ $25/mo target, $200/mo ceiling |

## 3. Explicit Non-Goals

The system MUST NOT attempt to do any of the following in Phase 1–3:

- Replace the existing Canva-managed website.
- Process payments, donations, or accounting.
- Replace donor/CRM systems or do fundraising.
- Provide native iOS or Android apps.
- Serve multiple organizations or franchises.
- Handle background checks in Phase 1–2 (§12).
- Perform credentialing, insurance, or liability management.
- Do predictive/ML matching of volunteers to events.

## 4. Users & Roles

| Role | Description | Auth |
|---|---|---|
| Visitor | Anonymous public | None |
| Applicant | Submitted the volunteer form, not yet approved | Email magic link |
| Volunteer | Approved and active | Email/SMS magic link |
| Coordinator | Manages events/shifts/rosters for assigned events | Magic link + role |
| Admin | Full access: people, roles, settings, integrations, exports | Magic link + role + TOTP 2FA (SHOULD) |
| System | Scheduled jobs: reminders, waitlist promotion, retention | IAM role — no long-lived credentials (§13) |

Permission matrix (summary):

| Capability | Visitor | Volunteer | Coordinator | Admin |
|---|---|---|---|---|
| View public events | MUST | MUST | MUST | MUST |
| Apply / view own profile | MUST | MUST | MUST | MUST |
| View own signups | — | MUST | MUST | MUST |
| Cancel/replace own signup | — | MUST | MUST | MUST |
| Create/edit events & shifts | — | — | MUST | MUST |
| Assign/remove any volunteer | — | — | MUST | MUST |
| View full volunteer roster/PII | — | — | MUST | MUST |
| Send broadcasts | — | — | SHOULD | MUST |
| Edit settings & credentials | — | — | — | MUST |
| Export / delete personal data | — | self only | — | MUST |
| Read audit log | — | — | — | MUST |

## 5. Domain Model

Minimum viable entity set. Field types are indicative, not prescriptive.

### Person (single identity for all humans)
`id`, `first_name` (MUST), `last_name` (MUST), `email` (MUST, unique, normalized lowercase), `phone` (SHOULD; E.164 normalized), `email_verified_at`, `sms_opt_in`, `sms_opt_in_at`, `email_opt_in`, `status` (`pending|active|paused|inactive|blocked`), `role`, `consent_at`, `created_at`, `updated_at`, `notes` (private).

### VolunteerProfile (1:1 with Person, present once approved)
`skills[]`, `interests[]`, `bio`, `preferred_locations[]`, `joined_at`, `last_active_at`, `hour_goal`.

### Availability
`person_id`, `kind` (`recurring|one_off`), `weekday`, `start_time`, `end_time`, `timezone` (`America/Chicago`), `specific_date` (nullable).

### Event
`id`, `title` (MUST), `description`, `location`, `start_at`, `end_at`, `is_public`, `status` (`draft|published|archived`), `contact_email`, `template_id` (nullable, for recurring patterns).

### Shift
`id`, `event_id`, `title`, `start_at`, `end_at`, `capacity` (MUST, ≥1), `notes`, `required_skills[]`, `open_to_public` (bool).

### Signup
`id`, `person_id`, `shift_id`, `status` (`pending|confirmed|waitlisted|cancelled|no_show|completed`), `created_at`, `cancelled_at`, `scheduled_hours`, `actual_hours`, `checked_in_at`, `checked_out_at`, `checkin_method` (`admin|kiosk|qr`), `assigned_by`.

Constraint: one Signup per (`person_id`, `shift_id`) that is not `cancelled`. Confirmed count per shift MUST NOT exceed `capacity`; overflow becomes `waitlisted`.

### Communication
`id`, `channel` (`email|sms`), `audience_query` (JSON of filters), `template_id`, `subject`, `body`, `scheduled_at`, `sent_at`, `created_by`.

### MessageLog
`id`, `communication_id` (nullable for transactional), `person_id`, `channel`, `provider_id`, `status` (`queued|sent|delivered|bounced|failed|opted_out`), `error`, `created_at`.

### CheckIn / Attendance
Represented by Signup fields above. One Signup MAY have multiple check-in events only if the shift spans a break (not required in Phase 1).

### Tag, Note, AuditEvent
`Tag` + `person_tag` join (for cohorts like "Board", "Spanish speaker", "Youth helper").
`Note`: person-scoped private free text with author.
`AuditEvent`: `actor_id`, `action`, `target_type`, `target_id`, `before`, `after`, `created_at`.

### Extension seam for background checks (build schema only, no UI in Phase 1)
`ConsentGrant` (`person_id`, `purpose`, `text`, `consented_at`, `revoked_at`) and `BackgroundCheck` (`person_id`, `provider`, `status`, `completed_at`, `result_code`). MUST NOT store SSN, date of birth, or government ID in Phase 1.

## 6. Authentication & Access Control

- All private pages MUST require an authenticated session.
- Volunteers and coordinators MUST use **passwordless sign-in**: an emailed magic link or a one-time email code (the terms are interchangeable here), with SMS one-time codes as a fallback for volunteers who only provided a phone.
- Passwords MUST NOT be stored, requested, or used as a second factor.
- Admin MUST use passwordless sign-in **plus** TOTP second factor (SHOULD in Phase 1, MUST in Phase 2).
- Sign-in artifacts (links and codes) MUST be single-use, expire in ≤ 15 minutes, be bound to the requesting person, and MUST NOT carry PII or role in the payload.
- Sessions MUST use `HttpOnly`, `Secure`, `SameSite=Lax` cookies; rate-limit auth endpoints per email/IP; log all sign-ins.
- A managed identity service SHOULD be used instead of hand-rolled sign-in cryptography when it satisfies the MUSTs above (§13).
- Where the identity service issues bearer tokens, the application MUST still maintain its own revocable session store, so a person can be signed out of every device at once.
- CSRF protection MUST cover all state-changing requests.
- Role checks MUST happen server-side on every request. Client-side route hiding is not sufficient.
- Admin MUST be able to force-sign-out a person and revoke all tokens.

## 7. Functional Requirements

Moved to **`FUNCTIONAL-REQUIREMENTS.md`** — FR-101 through FR-1203, in twelve subsections numbered
§7.1–§7.12 to preserve existing cross-references. The wording and priorities are unchanged by the move.

Those requirements remain governed by this document: the permission matrix (§4), the domain constraints
in §5 (including the capacity and waitlist rules), the authentication and access-control rules in §6,
the acceptance criteria in §8, and the phase assignment in §12.

## 8. User Stories & Acceptance Criteria

Key flows. Implementing these correctly is the acceptance gate for Phase 1.

1. **Apply as a visitor**
   Given I arrive from a Canva button, When I submit name, email, phone, and check "text me reminders", Then I receive a verification email, a `pending` Person exists with consent timestamp and source recorded, and no SMS is sent.

2. **Approve an applicant**
   Given an applicant is pending, When an admin approves, Then status becomes `active`, a welcome email with a single-use dashboard link is sent, and the audit log records the actor and time.

3. **Sign up and get reminded**
   Given a published event with a 4-slot shift and 3 confirmed volunteers, When an authenticated volunteer signs up, Then they become the 4th confirmed volunteer, receive a confirmation email, and a reminder is scheduled 48 hours before the shift start.

4. **Waitlist promotion**
   Given a full shift with 2 waitlisted volunteers, When the earliest confirmed volunteer cancels, Then the first waitlisted volunteer becomes `confirmed`, receives a notification, and the second remains waitlisted.

5. **Event-day check-in**
   Given it is event day and a volunteer is confirmed, When a coordinator searches the roster and marks them checked in, Then `checked_in_at` and `actual_hours` are stored, the roster shows them as checked in, and hours appear in that quarter's report.

6. **Unsubscribe**
   Given a volunteer previously opted into SMS, When they text STOP to the sending number, Then `sms_opt_in` becomes false immediately with a timestamp, no further SMS is sent to that number, and the opt-out is auditable.

## 9. Non-Functional Requirements

Moved to **`NON-FUNCTIONAL-REQUIREMENTS.md`** — NFR-01 through NFR-25 covering scale, cost,
availability and performance, accessibility and reach, data protection, security, compliance, and
platform constraints. Each row carries a testable target and a rationale. The `NFR-xx` identifiers
referenced elsewhere in this document and in `ARCHITECTURE.md` are unchanged by the move.

NFR-13 (retention) and FR-1202 (anonymize rather than delete) are a coupled pair: the resolution is
described in `ARCHITECTURE.md` §6.3 and MUST NOT be "simplified" later.

## 10. Integrations

### 10.1 Canva website (MUST)
The existing site at `https://artrushmn.org` is built in Canva, which cannot run custom code, store state, or perform authentication. Therefore:

- Every app page a volunteer or visitor needs MUST be reachable by a plain HTTPS link placed in a Canva button.
- The app MUST handle these entry points:
  - `/volunteer/apply` — application form (may accept `?source=canva` and `?ref=` for attribution).
  - `/events` — public events list.
  - `/events/{id}` — public event detail with signup call to action.
  - `/dashboard` — volunteer dashboard after magic-link sign-in.
- Public pages MUST NOT require authentication and MUST NOT block on missing query params.
- Query parameters MAY prefill fields, but MUST NOT be trusted for authorization, role, or identity. Identity is resolved only server-side after auth.
- Assume Canva opens links in a new tab; the app must be fully usable standalone, including a visible "ArtRush MN" brand and a link back to the main site.

### 10.2 Email (MUST)
- Provider-agnostic adapter interface: `send_email(to, subject, body_html, body_text)`, `get_status(provider_id)`.
- Per TR-02, Amazon SES is the implementation of record. Non-AWS providers MAY be used behind the same adapter only with a decision record.
- Verify the sending domain (SPF/DKIM/DMARC) as part of setup.
- SES accounts start in a **sandbox that only delivers to verified addresses**. Requesting production access takes days, so this is a Phase 1 setup task, not a launch-week task.
- Bounces and complaints MUST be delivered to the app (via SNS), mark the contact invalid, and notify an admin.

### 10.3 SMS (SHOULD in Phase 1, MUST in Phase 2)
- Same adapter pattern as email.
- Per TR-02, Amazon SNS (or Pinpoint SMS) is the implementation of record. Twilio or Telnyx MAY be used behind the same adapter only with a decision record.
- Budget for US A2P 10DLC brand and campaign registration, which is mandatory for business SMS to US numbers, is registered through the AWS console, and is not instant — plan for weeks, not days.
- Inbound message handling MUST at minimum recognize STOP/START/HELP.
- Full two-way conversations are out of scope.
- Email-to-SMS carrier gateways MUST NOT be used for required reminders; carriers have deprecated most gateways and delivery is unreliable.
- Cost ceiling check: at 5,000 shifts and ~2 SMS each, expect roughly $60–80/year at typical rates — well inside budget, but broadcasts to 1,000 volunteers must warn the sender.

### 10.4 Calendar (MAY)
`.ics` download per shift/event only. No Google/Microsoft OAuth in Phase 1–2.

### 10.5 Sheets/BI (SHOULD)
CSV export plus optional scheduled push to a Google Sheet via webhook, since coordinators already use Sheets.

### 10.6 Background checks (Phase 3, schema seam only now)
- Design so a provider adapter can be added without schema change.
- Requires explicit, separately-stored consent per §5 and MUST gate assignment status on check result once enabled.
- Result codes only (pass/fail/needs review) — never store full check reports in the app.

## 11. Constraints & Assumptions

Constraints:
- Recurring cost target ≤ $25/mo; hard ceiling $200/mo.
- Application language is JavaScript on Node.js; cloud is AWS; serverless services preferred (TR-01..TR-03 in §13).
- One logical application with one deployable artifact and one primary data store. Serverless functions are parts of the application, not independently owned services.
- The app is a subdomain or folder path on the organization's domain, or a managed app domain with a redirect from Canva.
- Must be maintainable by one part-time technical volunteer, so no always-on servers to patch and no build server to babysit.

Assumptions:
- English is the only launch language (Spanish is an open question, §14).
- Timezone is `America/Chicago` for all scheduling and quiet hours.
- One physical primary location (Iron Horse Arts) with occasional off-site events.
- Volunteers are adults; youth volunteering is handled off-system unless §14 says otherwise.
- The organization owns the sending email domain and the SMS number/brand.

## 12. Phasing

`FR-xxx` identifiers are defined in `FUNCTIONAL-REQUIREMENTS.md`; `NFR-xx` identifiers in
`NON-FUNCTIONAL-REQUIREMENTS.md`. Phase membership is decided here and nowhere else.

**Phase 1 — MVP (launch on this alone)**
FR-101–104, 201–202, 401–402, 501–504, 601–602, 701–703, 706–707, 801–802, 804, 1001–1003, 1101–1104, 1201–1202, plus §6 auth and the Phase 1 NFR gates NFR-11, NFR-12, NFR-15, NFR-20, NFR-23, NFR-24, and NFR-25. Email only; SMS behind a disabled feature flag.

Phase 1 also includes platform setup that has external lead time and therefore cannot be deferred:
AWS account with root MFA, IAM Identity Center, and budget alarms; verified sending domain; **SES
production access request**; and **A2P 10DLC brand/campaign registration** even though SMS stays
disabled until Phase 2.

**Phase 2**
FR-105–106, 203–204, 301–303, 403–404, 505–506, 603–604, 704–705, 708, 803, 805–806, 901–905, 1004–1005, 1203, SMS enabled with 10DLC, admin TOTP, availability matching, `.ics`.

**Phase 3**
Background checks via consent + adapter, multilingual, advanced matching, two-way SMS, SSO with the main site.

## 13. Platform Constraints & Technical Approach

The following were added by the owner and are **binding**, not recommendations:

- **TR-01 (MUST) — Language:** the application is written in **JavaScript**, running on a Node.js LTS
  runtime. TypeScript MAY be used as the source language only if it compiles to plain JavaScript and
  the maintained output stays readable to the volunteer maintainer.
- **TR-02 (MUST) — Cloud:** the deployment target is **Amazon Web Services**. Non-AWS vendors MAY only
  be used behind an adapter for a capability AWS does not provide, with a decision record.
- **TR-03 (SHOULD) — Serverless:** AWS-managed serverless services (Lambda, DynamoDB, API Gateway, SES,
  SNS, EventBridge) are preferred over always-on compute. This is a preference, not an absolute: if a
  MUST requirement cannot be met serverlessly within NFR-05, non-serverless AWS (for example RDS) MAY be
  used, recorded in `docs/decisions.md`.

`ARCHITECTURE.md` turns these constraints into concrete choices. On *how* to build, follow
`ARCHITECTURE.md`; on *what must be true*, this document still wins.

Guardrails that apply regardless of platform choice (they exist to stop an LLM from over-engineering a
1,000-user internal tool):

- **Shape:** one logical application, one deployable artifact, one primary data store. No microservices,
  no separately owned services, no SPA, no separate JSON API tier for the volunteer UI.
- **Rendering:** server-rendered HTML with progressive enhancement. The authorizer proves *who* you are;
  the application still enforces *what you may do* (§6).
- **Data:** the model in §5 MUST remain expressible with the chosen store's atomic primitives. The
  capacity and waitlist invariants in §5 MUST stay enforceable atomically, whichever store is used.
- **Auth:** passwordless sign-in via a managed identity service. No passwords, and no hand-rolled token
  cryptography in application code.
- **Styling:** Tailwind or plain modern CSS, compiled offline and committed. No build server.
- **Jobs:** serverless scheduler for reminders, waitlist reconciliation, and retention sweeps.
  Idempotent and retry-safe; reminders MUST NOT double-send.
- **Local development:** the app MUST run, and the acceptance scenarios in §8 MUST be exercisable, on a
  developer laptop with **no AWS credentials and no internet**, using emulated data stores and stub
  providers.
- **Required deliverables:** `README.md` with setup in ≤ 3 commands, `.env.example`, infrastructure
  deploy/rollback instructions, seed script (admin user + demo event + 5 volunteers), test suite
  covering auth, signup, capacity, waitlist, check-in, and hours math, `docs/decisions.md`,
  `CHANGELOG.md`, deployment and restore runbook.
- **MUST NOT:** store passwords; put PII in URLs, analytics, or third-party client scripts; introduce
  always-on brokers or caches (Redis, RabbitMQ, Kafka) where a serverless-native queue or stream would
  do; require a build farm or a paid developer account tier to contribute; create long-lived AWS access
  keys for humans.

## 14. Open Questions

These MUST be resolved by ArtRush MN before or during the relevant phase; implementers should pick the simplest assumption and record it.

1. Minimum volunteer age, and are minors ever registered? Affects emergency-contact fields and parental consent.
2. Do we need emergency contact or medical notes for any role?
3. Confirm the retention period in NFR-13; grant obligations may require longer than 3 years.
4. Who registers the A2P 10DLC brand and pays the registration fee, and what is the sending number?
5. Is Spanish translation needed for public-facing pages?
6. Which app domain/URL will the Canva site link to, and who controls DNS?
7. Do we need multiple event locations tracked as first-class data?
8. Which grant reporting periods must the hours report support (calendar quarter vs fiscal year)?
9. Are coordinators allowed to see other coordinators' volunteers, or only their assigned events?
10. Who is named in the privacy policy, and does the organization already have one?
11. Who owns the AWS account and the billing card, who holds root MFA, and who is the named contact for
    AWS abuse/billing notices? Budget alarms should fire at $10/mo (informational) and $200/mo (hard
    ceiling).
12. Who can approve the SES production-access request and the A2P 10DLC brand/campaign registration,
    since both have multi-day external lead times and block launch?
