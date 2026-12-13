# Changelog

All notable changes to the ArtRush MN volunteer app. Format follows
Keep-a-Changelog; versions are SemVer. Requirement IDs (`FR-xxx`, `NFR-xx`)
reference `FUNCTIONAL-REQUIREMENTS.md` / `NON-FUNCTIONAL-REQUIREMENTS.md`.

## 0.1.0 — Phase 1 (MVP)

### Added

- **App skeleton** per ARCHITECTURE §5: Express 5 + server-rendered EJS,
  plain HTML forms, committed CSS, strict CSP with zero client JavaScript
  (NFR-09/11, decision D-2026-12). One artifact runs locally (`server.js`)
  and in Lambda (`handler.js`).
- **Auth (§6, D-2026-13):** passwordless magic links (single-use, hashed,
  ≤15 min), app-owned revocable sessions with rotation, force sign-out,
  enumeration-resistant responses, NFR-19 rate limits, double-submit CSRF
  (NFR-18), per-request role guards (ARCHITECTURE §9.2, D-2026-10).
- **People & intake:** FR-101 application (Canva `?source`/`?ref` capture),
  FR-102 email verification, FR-103 consent + SMS opt-in capture, FR-104
  approve/reject/defer (welcome email with single-use sign-in link),
  FR-1101 roles, FR-201/202 profile + email/phone re-verification (D-2026-07).
- **Catalog & scheduling:** FR-401/402 events & shifts CRUD with publish
  workflow; FR-501–504 one-click signup, cancellation with atomic
  waitlist promotion (epoch-guarded, D-2026-02), FIFO order (D-2026-11),
  no-overbooking invariant (§7.2, D-2026-01) and FR-504 overlap guard;
  FR-601/602 coordinator assignment with audited capacity override.
- **Attendance & hours:** FR-801/802 roster + check-in/out with
  idempotency markers (FR-806 support), no-show, undo; FR-804 hours
  committed at check-in with delta-only rollup updates (D-2026-05);
  `HourTotals` month keys with quarter/year sums (D-2026-04); rebuild
  safety net (ARCHITECTURE §13).
- **Notifications (§8):** transactional outbox with dedupe keys, consent +
  kill-switch re-check at send time (FR-702/703/704/706, FR-1104),
  reminder windows (48 h / 2 h), FR-707 editable templates, SES bounce
  webhook handling (§10.2), SMS behind a disabled flag (Phase 1); inbound
  STOP/START honored from day one (D-2026-16).
- **Reporting & export:** FR-1001 hours report (by person/event, month/
  quarter/year), FR-1002 CSV with UTF-8 BOM, FR-1003 quarter hours on the
  dashboard.
- **Privacy:** FR-1201 self + admin JSON data export, FR-1202
  anonymize-in-place tombstones preserving hour totals (§6.3).
- **Admin:** applicant queue, people roster, roles/status, audit log
  (FR-1103), settings (FR-1102), flags (FR-1104), reports/exports.
- **Jobs:** outbox dispatch (3-attempt dead-letter), reminders, waitlist
  reconciler, monthly S3 full export (NFR-12, D-2026-17) via
  `handler.jobs` + EventBridge schedules.
- **Zero-credential local dev (§13, D-2026-14):** in-process DynamoDB-shaped
  store (conditions, transactions incl. the 4-item ceiling, GSIs) with stub
  email/SMS providers and a `/dev/outbox` mailbox; `seed/seed.js` demo data.
- **Infrastructure (D-2026-15):** `infra/template.yaml` CloudFormation —
  26 PITR/TTL/GSI'd tables, web + jobs Lambdas, HTTP API, EventBridge
  Scheduler, least-privilege IAM, S3 export bucket, alarms + budget
  (NFR-05). Docs: `docs/decisions.md`, `docs/deployment.md`,
  `docs/restore.md`, `tables/README.md`; restore loader
  `scripts/load-snapshot.js`.
- **Tests:** `tests/acceptance.test.js` implements all six §8 acceptance
  scenarios against stub providers; suites for auth, authz matrix,
  scheduling invariants, hours/DST, notification/privacy ops, and
  page-render smoke (101 tests).

### Known gaps (Phase 1.5 candidates, see decisions log)

- SES sender identity is env-only (D-2026-18).
- FR-805/806 are nominally Phase 2; the idempotency machinery that keeps
  retries from double-committing a persisted check-in (the "never lose /
  never duplicate" core of FR-806) is already implemented, but the kiosk
  (FR-803/805) surface is not.
