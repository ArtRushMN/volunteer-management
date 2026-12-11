# ArtRush MN Volunteer Management — Functional Requirements

## Document Control

| Field | Value |
|---|---|
| Version | 0.1.0 |
| Status | Draft for review |
| Owner | ArtRush MN |
| Audience | AI code generators and/or volunteer developers |
| Related | `REQUIREMENTS.md` (master: scope, roles, data model, auth, phasing, platform constraints), `NON-FUNCTIONAL-REQUIREMENTS.md`, `ARCHITECTURE.md` |

**Scope of this document:** what the system must *do* — features, workflows, and behavior, each with an
FR ID and a priority. Scale, cost, performance, security, accessibility, and compliance limits live in
`NON-FUNCTIONAL-REQUIREMENTS.md`. Domain entities, roles, and the permission matrix remain in
`REQUIREMENTS.md` §4–§5, and authentication rules in §6.

### Reading rules

- **MUST / MUST NOT / SHOULD / MAY** carry their RFC 2119 meaning; precedence MUST → SHOULD → MAY.
- **FR IDs are permanent.** Never renumber or reuse an ID. Retiring a requirement means marking it
  `REMOVED (v0.x)` and leaving it in place, so `ARCHITECTURE.md` and commit history stay resolvable.
- Each FR has exactly one priority. If a feature's priority is unclear, it is a **draft MUST** until the
  owner confirms it.
- Section numbers retain their original `REQUIREMENTS.md` §7.x labels so historical cross-references
  keep resolving.
- Where a requirement is ambiguous, choose the simplest option that satisfies the MUST and record the
  decision in `docs/decisions.md`.
- **Phase assignment** is not repeated here. See `REQUIREMENTS.md` §12.
- Acceptance criteria for the critical flows remain in `REQUIREMENTS.md` §8.

### Index

| Section | Covers | IDs |
|---|---|---|
| §7.1 | Intake & onboarding | FR-101–106 |
| §7.2 | Volunteer profile | FR-201–204 |
| §7.3 | Skills, interests, availability | FR-301–303 |
| §7.4 | Events & shifts | FR-401–405 |
| §7.5 | Self-service signup | FR-501–506 |
| §7.6 | Coordinator assignment | FR-601–604 |
| §7.7 | Reminders & notifications | FR-701–708 |
| §7.8 | Check-in & attendance | FR-801–806 |
| §7.9 | Communications | FR-901–905 |
| §7.10 | Reporting & export | FR-1001–1005 |
| §7.11 | Administration | FR-1101–1104 |
| §7.12 | Privacy operations | FR-1201–1203 |

## 7.1 Intake & onboarding
- FR-101 (MUST) Public "Become a Volunteer" page collects first name, last name, email, phone, and free-text interests. It MUST work unauthenticated, on mobile, and be reachable from a plain URL.
- FR-102 (MUST) Double opt-in for email: unverified Person is `pending`; verification email is required before approval.
- FR-103 (MUST) SMS opt-in requires a separate explicit checkbox with consent text, timestamp, and source captured. Pre-checked boxes are prohibited.
- FR-104 (MUST) Admin/coordinator reviews applicants and approves, rejects (with reason), or defers. Approval moves Person to `active` and emails a welcome with a dashboard magic link.
- FR-105 (SHOULD) Applicants can re-verify a stale link and update their own contact info before approval.
- FR-106 (SHOULD) Duplicate detection on email and normalized phone at submit time.

## 7.2 Volunteer profile
- FR-201 (MUST) Volunteers can view and edit name, email, phone, interests, and availability.
- FR-202 (MUST) Email or phone changes require re-verification before taking effect.
- FR-203 (SHOULD) Volunteer dashboard shows upcoming shifts, past hours, and account status.
- FR-204 (SHOULD) Volunteers can pause or withdraw participation; admins can reactivate.

## 7.3 Skills, interests, availability
- FR-301 (MUST) Admin maintains a controlled list of skills/interest tags. Free-text additions require admin approval.
- FR-302 (SHOULD) Availability captured as recurring weekly windows plus one-off exceptions, in `America/Chicago`.
- FR-303 (SHOULD) Shifts can list required/preferred skills; the signup UI shows a non-blocking mismatch warning.

## 7.4 Events & shifts
- FR-401 (MUST) CRUD for events and nested shifts, including capacity, times, and location.
- FR-402 (MUST) Events are `draft` until explicitly published; only published events are visible to visitors.
- FR-403 (SHOULD) Duplicate an event (and its shifts) as a template for recurring programming (e.g. monthly community market).
- FR-404 (SHOULD) Editing shift `capacity` downward triggers a waitlist re-evaluation and notifies affected volunteers.
- FR-405 (MAY) Download an `.ics` file for a shift or event. No OAuth calendar sync in Phase 1–2.

## 7.5 Self-service signup
- FR-501 (MUST) Authenticated volunteers can browse published events, see open shifts, and sign up in one click.
- FR-502 (MUST) When a shift is full, volunteers can join a waitlist; cancellation by a confirmed volunteer auto-promotes the next waitlisted volunteer in FIFO order and notifies them.
- FR-503 (MUST) Volunteers can cancel their own signup; cancellation is recorded with timestamp.
- FR-504 (MUST) Prevent double-booking overlapping shifts for the same person.
- FR-505 (SHOULD) Show remaining hours, shift distance/effort, and "who else is signed up" (first name + initials only) to build social motivation.
- FR-506 (MAY) Event page visible to visitors with a prominent signup call to action.

## 7.6 Coordinator assignment
- FR-601 (MUST) Coordinator can assign any active volunteer to any shift and override capacity with a reason.
- FR-602 (MUST) When assigning, a picker searches by name, email, phone, and filters by skill, availability, and already-booked status.
- FR-603 (SHOULD) Suggest volunteers whose availability matches an unfilled shift.
- FR-604 (SHOULD) Manual waitlist reordering for coordinator judgment.

## 7.7 Reminders & notifications
- FR-701 (MUST) Transactional email on signup confirmation, cancellation, waitlist promotion, assignment, approval, and rejection.
- FR-702 (MUST) Reminder to confirmed volunteers 48 hours before a shift, with opt-out awareness.
- FR-703 (SHOULD) Second reminder 2 hours before the shift via the volunteer's preferred channel.
- FR-704 (MUST) Honor `email_opt_in` / `sms_opt_in` on every send, and MUST honor SMS `STOP`/`START`/`HELP` keywords immediately.
- FR-705 (MUST) Respect quiet hours: no SMS outside 08:00–20:00 America/Chicago.
- FR-706 (MUST) Every outbound message MUST be recorded in MessageLog with provider status.
- FR-707 (SHOULD) Templates for subject/body per notification type, editable by admin, with preview before sending.
- FR-708 (MAY) Digest email of unfilled shifts for coordinators.

## 7.8 Check-in & attendance
- FR-801 (MUST) Event roster page showing confirmed, waitlisted, checked-in, and no-show volunteers per shift, sorted by check-in status.
- FR-802 (MUST) Check in by searching a roster for a name, email, or phone.
- FR-803 (SHOULD) QR code or short alphanumeric code on a shift page that pre-fills a check-in link for self-service kiosk check-in.
- FR-804 (MUST) Mark no-show, check out, and record actual hours; hours default to scheduled hours.
- FR-805 (SHOULD) Allow walk-in volunteers from the roster, creating a signup and check-in in one step.
- FR-806 (MUST) Roster must render and accept check-ins on a phone with no reliable network — degrade gracefully with a retry, and never lose a check-in already persisted.

## 7.9 Communications
- FR-901 (MUST) Admin/coordinator can send an email broadcast to a filtered audience (role, status, skill, location, availability).
- FR-902 (SHOULD) SMS broadcast to filtered audience for urgent messages only, with a warning about cost and quiet hours.
- FR-903 (MUST) Every audience selection previews the recipient count and delivery channel before send.
- FR-904 (MUST) Include unsubscribe link in every email and STOP instructions in every SMS.
- FR-905 (SHOULD) Per-message delivery report: sent, delivered, bounced, failed, opted out.

## 7.10 Reporting & export
- FR-1001 (MUST) Volunteer hours report by volunteer, event, and date range, with monthly/quarterly/yearly groupings.
- FR-1002 (MUST) CSV export of volunteers, signups, and hours, filterable, UTF-8 with BOM for Excel compatibility.
- FR-1003 (MUST) Show "hours logged this quarter" clearly, since grant reports depend on it.
- FR-1004 (SHOULD) Fill-rate report: events with unfilled shifts, and no-show rate by event.
- FR-1005 (SHOULD) Full-database export (CSV or JSON) on demand, so the organization is never locked in.

## 7.11 Administration
- FR-1101 (MUST) Manage roles and assign roles to people.
- FR-1102 (MUST) Configure email and SMS provider credentials, default from-address, and from-number via settings (not code edits).
- FR-1103 (MUST) Read-only audit log viewable by admin, filtered by actor and date.
- FR-1104 (MUST) Feature flags for email and SMS so either channel can be disabled without a redeploy.

## 7.12 Privacy operations
- FR-1201 (MUST) On request, produce a person's full data export (profile, signups, hours, messages, notes).
- FR-1202 (MUST) On request, delete or anonymize a person's record while preserving hour totals needed for historical grant reports (replace the person with an anonymized aggregate row rather than deleting the hours).
- FR-1203 (SHOULD) Automatically flag people inactive for > 24 months for review; anonymize after the retention period defined in NFR-13 (`NON-FUNCTIONAL-REQUIREMENTS.md`).
