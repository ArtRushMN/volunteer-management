# ArtRush MN Volunteer Management Application — Requirements

## Document Control

| Field | Value |
|---|---|
| Version | 0.1.0 (draft) |
| Status | Draft for review |
| Owner | ArtRush MN |
| Audience | AI code generators and/or volunteer developers |
| Related | `ARTRUSHMN.md` (organizational profile) |

### How to use this document

The intended implementer is an LLM. Rules of engagement:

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
| System | Scheduled jobs: reminders, waitlist promotion, retention | API keys |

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
- Volunteers and coordinators MUST use **passwordless magic links** sent by email, with SMS one-time codes as a fallback for volunteers who only provided a phone.
- Admin MUST use magic link **plus** TOTP second factor (SHOULD in Phase 1, MUST in Phase 2).
- Magic links MUST be single-use, expire in ≤ 15 minutes, be bound to the requesting person, and MUST NOT carry PII or role in the payload.
- Sessions MUST use `HttpOnly`, `Secure`, `SameSite=Lax` cookies; rate-limit auth endpoints per email/IP; log all sign-ins.
- CSRF protection MUST cover all state-changing requests.
- Role checks MUST happen server-side on every request. Client-side route hiding is not sufficient.
- Admin MUST be able to force-sign-out a person and revoke all tokens.

## 7. Functional Requirements

### 7.1 Intake & onboarding
- FR-101 (MUST) Public "Become a Volunteer" page collects first name, last name, email, phone, and free-text interests. It MUST work unauthenticated, on mobile, and be reachable from a plain URL.
- FR-102 (MUST) Double opt-in for email: unverified Person is `pending`; verification email is required before approval.
- FR-103 (MUST) SMS opt-in requires a separate explicit checkbox with consent text, timestamp, and source captured. Pre-checked boxes are prohibited.
- FR-104 (MUST) Admin/coordinator reviews applicants and approves, rejects (with reason), or defers. Approval moves Person to `active` and emails a welcome with a dashboard magic link.
- FR-105 (SHOULD) Applicants can re-verify a stale link and update their own contact info before approval.
- FR-106 (SHOULD) Duplicate detection on email and normalized phone at submit time.

### 7.2 Volunteer profile
- FR-201 (MUST) Volunteers can view and edit name, email, phone, interests, and availability.
- FR-202 (MUST) Email or phone changes require re-verification before taking effect.
- FR-203 (SHOULD) Volunteer dashboard shows upcoming shifts, past hours, and account status.
- FR-204 (SHOULD) Volunteers can pause or withdraw participation; admins can reactivate.

### 7.3 Skills, interests, availability
- FR-301 (MUST) Admin maintains a controlled list of skills/interest tags. Free-text additions require admin approval.
- FR-302 (SHOULD) Availability captured as recurring weekly windows plus one-off exceptions, in `America/Chicago`.
- FR-303 (SHOULD) Shifts can list required/preferred skills; the signup UI shows a non-blocking mismatch warning.

### 7.4 Events & shifts
- FR-401 (MUST) CRUD for events and nested shifts, including capacity, times, and location.
- FR-402 (MUST) Events are `draft` until explicitly published; only published events are visible to visitors.
- FR-403 (SHOULD) Duplicate an event (and its shifts) as a template for recurring programming (e.g. monthly community market).
- FR-404 (SHOULD) Editing shift `capacity` downward triggers a waitlist re-evaluation and notifies affected volunteers.
- FR-405 (MAY) Download an `.ics` file for a shift or event. No OAuth calendar sync in Phase 1–2.

### 7.5 Self-service signup
- FR-501 (MUST) Authenticated volunteers can browse published events, see open shifts, and sign up in one click.
- FR-502 (MUST) When a shift is full, volunteers can join a waitlist; cancellation by a confirmed volunteer auto-promotes the next waitlisted volunteer in FIFO order and notifies them.
- FR-503 (MUST) Volunteers can cancel their own signup; cancellation is recorded with timestamp.
- FR-504 (MUST) Prevent double-booking overlapping shifts for the same person.
- FR-505 (SHOULD) Show remaining hours, shift distance/effort, and "who else is signed up" (first name + initials only) to build social motivation.
- FR-506 (MAY) Event page visible to visitors with a prominent signup call to action.

### 7.6 Coordinator assignment
- FR-601 (MUST) Coordinator can assign any active volunteer to any shift and override capacity with a reason.
- FR-602 (MUST) When assigning, a picker searches by name, email, phone, and filters by skill, availability, and already-booked status.
- FR-603 (SHOULD) Suggest volunteers whose availability matches an unfilled shift.
- FR-604 (SHOULD) Manual waitlist reordering for coordinator judgment.

### 7.7 Reminders & notifications
- FR-701 (MUST) Transactional email on signup confirmation, cancellation, waitlist promotion, assignment, approval, and rejection.
- FR-702 (MUST) Reminder to confirmed volunteers 48 hours before a shift, with opt-out awareness.
- FR-703 (SHOULD) Second reminder 2 hours before the shift via the volunteer's preferred channel.
- FR-704 (MUST) Honor `email_opt_in` / `sms_opt_in` on every send, and MUST honor SMS `STOP`/`START`/`HELP` keywords immediately.
- FR-705 (MUST) Respect quiet hours: no SMS outside 08:00–20:00 America/Chicago.
- FR-706 (MUST) Every outbound message MUST be recorded in MessageLog with provider status.
- FR-707 (SHOULD) Templates for subject/body per notification type, editable by admin, with preview before sending.
- FR-708 (MAY) Digest email of unfilled shifts for coordinators.

### 7.8 Check-in & attendance
- FR-801 (MUST) Event roster page showing confirmed, waitlisted, checked-in, and no-show volunteers per shift, sorted by check-in status.
- FR-802 (MUST) Check in by searching a roster for a name, email, or phone.
- FR-803 (SHOULD) QR code or short alphanumeric code on a shift page that pre-fills a check-in link for self-service kiosk check-in.
- FR-804 (MUST) Mark no-show, check out, and record actual hours; hours default to scheduled hours.
- FR-805 (SHOULD) Allow walk-in volunteers from the roster, creating a signup and check-in in one step.
- FR-806 (MUST) Roster must render and accept check-ins on a phone with no reliable network — degrade gracefully with a retry, and never lose a check-in already persisted.

### 7.9 Communications
- FR-901 (MUST) Admin/coordinator can send an email broadcast to a filtered audience (role, status, skill, location, availability).
- FR-902 (SHOULD) SMS broadcast to filtered audience for urgent messages only, with a warning about cost and quiet hours.
- FR-903 (MUST) Every audience selection previews the recipient count and delivery channel before send.
- FR-904 (MUST) Include unsubscribe link in every email and STOP instructions in every SMS.
- FR-905 (SHOULD) Per-message delivery report: sent, delivered, bounced, failed, opted out.

### 7.10 Reporting & export
- FR-1001 (MUST) Volunteer hours report by volunteer, event, and date range, with monthly/quarterly/yearly groupings.
- FR-1002 (MUST) CSV export of volunteers, signups, and hours, filterable, UTF-8 with BOM for Excel compatibility.
- FR-1003 (MUST) Show "hours logged this quarter" clearly, since grant reports depend on it.
- FR-1004 (SHOULD) Fill-rate report: events with unfilled shifts, and no-show rate by event.
- FR-1005 (SHOULD) Full-database export (CSV or JSON) on demand, so the organization is never locked in.

### 7.11 Administration
- FR-1101 (MUST) Manage roles and assign roles to people.
- FR-1102 (MUST) Configure email and SMS provider credentials, default from-address, and from-number via settings (not code edits).
- FR-1103 (MUST) Read-only audit log viewable by admin, filtered by actor and date.
- FR-1104 (MUST) Feature flags for email and SMS so either channel can be disabled without a redeploy.

### 7.12 Privacy operations
- FR-1201 (MUST) On request, produce a person's full data export (profile, signups, hours, messages, notes).
- FR-1202 (MUST) On request, delete or anonymize a person's record while preserving hour totals needed for historical grant reports (replace the person with an anonymized aggregate row rather than deleting the hours).
- FR-1203 (SHOULD) Automatically flag people inactive for > 24 months for review; anonymize after the retention period set in §9.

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

| ID | Requirement | Target | Rationale |
|---|---|---|---|
| NFR-01 | Volunteer records | 1,000 | Stated scale |
| NFR-02 | Events per year | 100 | Stated scale |
| NFR-03 | Signups per year | ~5,000 | Derived estimate |
| NFR-04 | Peak concurrency | 50 | Small-org reality; do not over-engineer |
| NFR-05 | Recurring cost | ≤ $25/mo target, $200/mo ceiling | Stated budget constraint |
| NFR-06 | Availability | 99% | Not business-critical |
| NFR-07 | Maintenance window | Avoid Friday–Saturday evenings | Event-heavy nights |
| NFR-08 | Server p95 latency | < 800 ms | Modest hardware is fine |
| NFR-09 | Mobile usability | Usable on 3G/4G phone, first load < 2s | Rural connectivity |
| NFR-10 | Browsers | Last 2 versions Chrome/Safari/Firefox/Edge + iOS/Android browsers | Standard |
| NFR-11 | Accessibility | WCAG 2.1 AA on all public and volunteer-facing pages | Public-facing nonprofit |
| NFR-12 | Backups | Automatic daily, ≥ 30 days retained, restore tested | Data loss is unrecoverable |
| NFR-13 | Retention | Keep while `active`; anonymize after configured period (default: 3 years after `last_active_at`) | Balance grant history vs privacy |
| NFR-14 | PII minimization | Collect only name, email, phone in Phase 1; no addresses, DOB, SSN, or government ID | Stated scope |
| NFR-15 | Transport security | TLS everywhere, HSTS | Baseline |
| NFR-16 | Encryption at rest | Provided by managed DB or disk encryption | Baseline |
| NFR-17 | Secrets | Server-side env/config only, never in client bundles or URLs | Baseline |
| NFR-18 | SQL injection / XSS / CSRF | Parameterized queries, output escaping, CSRF tokens | OWASP baseline |
| NFR-19 | Auth rate limiting | Yes, per account and per IP | Passwordless abuse |
| NFR-20 | PII in logs | MUST NOT be logged; mask emails/phones | Privacy |
| NFR-21 | SMS compliance | A2P 10DLC brand/campaign registration before sending marketing/broadcast SMS in the US; honor STOP/HELP | Carrier requirement |
| NFR-22 | Portability | Full data export in CSV/JSON; provider-agnostic adapters | No lock-in |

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
- Recommended providers (pick one): Resend, Postmark, AWS SES, or a cheap SMTP relay. Free tiers are acceptable at this scale.
- Verify the sending domain (SPF/DKIM/DMARC) as part of setup.
- Bounces MUST mark the contact invalid and notify an admin.

### 10.3 SMS (SHOULD in Phase 1, MUST in Phase 2)
- Same adapter pattern as email.
- Recommended: Twilio or Telnyx. Budget for US A2P 10DLC brand and campaign registration fees, which are mandatory for business SMS to US numbers and are not instant.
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
- Single small deployment, not a distributed system.
- The app is a subdomain or folder path on the organization's domain, or a managed app domain with a redirect from Canva.
- Must be maintainable by one part-time technical volunteer.

Assumptions:
- English is the only launch language (Spanish is an open question, §14).
- Timezone is `America/Chicago` for all scheduling and quiet hours.
- One physical primary location (Iron Horse Arts) with occasional off-site events.
- Volunteers are adults; youth volunteering is handled off-system unless §14 says otherwise.
- The organization owns the sending email domain and the SMS number/brand.

## 12. Phasing

**Phase 1 — MVP (launch on this alone)**
FR-101–104, 201–202, 401–402, 501–504, 601–602, 701–703, 706–707, 801–802, 804, 1001–1003, 1101–1104, 1201–1202, plus §6 auth and NFR-11/12/15/20. Email only; SMS behind a disabled feature flag.

**Phase 2**
FR-105–106, 203–204, 301–303, 403–404, 505–506, 603–604, 704–705, 708, 803, 805–806, 901–905, 1004–1005, 1203, SMS enabled with 10DLC, admin TOTP, availability matching, `.ics`.

**Phase 3**
Background checks via consent + adapter, multilingual, advanced matching, two-way SMS, SSO with the main site.

## 13. Recommended Technical Approach (non-binding)

The recommendation exists to stop an LLM from over-engineering a 1,000-user internal tool. Deviating is fine if the reasoning is recorded in `docs/decisions.md`.

- **Shape:** one monolithic server-rendered web app with minimal JavaScript. No microservices, no queues beyond a scheduled job runner, no SPA.
- **Language/framework:** anything mature the maintainer can read. Good fits: Django, Rails, Laravel, or Next.js + a conventional backend. Prefer boring, well-documented, single-binary/single-process.
- **Database:** SQLite for development; PostgreSQL in production on a free/low tier (Neon, Supabase, Railway, RDS, or a $6–12/mo VPS with Docker). SQLite is genuinely acceptable at this scale if backups are disciplined.
- **Hosting:** Fly.io, Render, Railway, Hetzner, DigitalOcean, or any managed PaaS in the $5–12/mo range. Cloud is acceptable.
- **Jobs:** scheduler for reminders, waitlist promotion, retention sweeps. Idempotent and retry-safe; reminders MUST NOT double-send.
- **Auth:** passwordless magic links implemented in-app or via a low-cost managed provider; admin session hardening in-app.
- **Styling:** Tailwind or plain modern CSS. Server-rendered templates preferred.
- **Required deliverables:** `README.md` with setup in ≤ 3 commands, `.env.example`, migration and rollback instructions, seed script (admin user + demo event + 5 volunteers), test suite covering auth, signup, capacity, waitlist, check-in, and hours math, `docs/decisions.md`, `CHANGELOG.md`, deployment and restore runbook.
- **MUST NOT:** store passwords; put PII in URLs, analytics, or third-party client scripts; adopt a framework that needs a build farm; introduce Redis/queues/microservices without a stated need.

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
