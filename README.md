# ArtRush MN Volunteer Management

Planning and specification repository for a web-based volunteer management application for
[ArtRush MN](https://artrushmn.org), a 501(c)(3) nonprofit building community arts and cultural
programming in Rush City, Minnesota.

## Contents

| File / directory | Purpose |
|---|---|
| `REQUIREMENTS.md` | The master specification. Read this first. Scope, goals, non-goals, roles, data model, authentication, integrations, constraints, phasing, and platform constraints (TR-01–TR-03). |
| `FUNCTIONAL-REQUIREMENTS.md` | What the system does. FR-101–FR-1203 across twelve areas: intake, profile, events, signup, assignment, reminders, check-in, communications, reporting, admin, privacy. |
| `NON-FUNCTIONAL-REQUIREMENTS.md` | How well it must behave. NFR-01–NFR-25 with testable targets: scale, cost, accessibility, security, retention, compliance, platform. |
| `ARCHITECTURE.md` | How to build it. JavaScript/Node.js on AWS serverless (Lambda, DynamoDB, API Gateway, Cognito, SES/SNS): deployment topology, module map, data invariants, notification pipeline, testing strategy, risks, escape hatch, and cost model. |
| `ARTRUSHMN.md` | Organizational background: mission, vision, guiding commitments. |
| `app/` | The Phase 1 MVP application: Express routes, EJS views, domain modules, store adapters (`app/store/`), notification pipeline (`app/jobs/`). |
| `server.js` / `handler.js` | Local entry point / Lambda entry point (`handler.handler`, `handler.jobs`). One artifact, two runtimes. |
| `seed/` | `npm run seed` — admin, coordinator, volunteers, demo events (idempotent). |
| `tests/` | Vitest suites; `tests/acceptance.test.js` **is** the §8 acceptance gate. |
| `infra/template.yaml` | The production stack (CloudFormation; see `docs/decisions.md` D-2026-15). |
| `tables/` | Table schema + access-pattern notes. |
| `docs/` | `decisions.md` (decision log), `deployment.md`, `restore.md`. |

## Running the app (Phase 1 MVP)

Zero credentials, zero containers, no network needed (§13):

```bash
npm install
npm run seed     # admin + demo data into .data/ (idempotent)
npm run dev      # http://localhost:3000
```

Prerequisite: Node.js 24 (npm 11). On a Nix host, `direnv allow` in this
directory is enough — `shell.nix` + `.envrc` put node, npm and npx on `PATH`
whenever you `cd` here (without direnv: `nix-shell`).

Sign in at `/signin` as `admin@example.invalid` (or any seeded email) — with
the stub email provider, every "sent" message appears at **`/dev/outbox`**,
including magic links. The in-process job loop dispatches the outbox, sends
reminders, and reconciles waitlists automatically. Config vocabulary is in
`.env.example`, read from the **environment** — nothing loads a `.env` file
yet. Every default is the safe local one except `SECURE_COOKIES`, which §6
requires in production.

If signing in returns **"Session expired — The form expired. Please try
again."**, the browser refused to store the `Secure` CSRF cookie over plain
http, so the form came back without it and the CSRF guard (NFR-18) rejected
the POST. Run the dev server without secure cookies:

```bash
SECURE_COOKIES=false npm run dev
```

The same page appears if you submit a form from a tab that predates your
sign-in; reload the page instead.

```bash
npm test         # 101 tests incl. the six §8 acceptance scenarios
```

Production deployment and rollback: `docs/deployment.md`. Backups/restore:
`docs/restore.md`. Ambiguity calls: `docs/decisions.md`.

## How to use this repository

The primary consumer of these documents is an AI code generator. When generating or modifying the
application:

1. Read `REQUIREMENTS.md` in full before writing code; it points to `FUNCTIONAL-REQUIREMENTS.md` and
   `NON-FUNCTIONAL-REQUIREMENTS.md` for the requirement detail.
2. Follow `ARCHITECTURE.md` for the concrete stack, module layout, and flow designs.
3. Implement Phase 1 (MVP) only, unless Phase 2 or Phase 3 is explicitly requested.
4. Respect the MUST / MUST NOT / SHOULD / MAY language and the priority order.
5. Reference requirements by **ID** (`FR-502`, `NFR-05`), never by document or section number — IDs are
   permanent and MUST NOT be renumbered.
6. When something is ambiguous, choose the simplest option that satisfies the MUST requirements and
   record the decision in `docs/decisions.md`.
7. Do not add features, frameworks, or dependencies beyond what `REQUIREMENTS.md` §13 allows.

## Status

**Phase 1 (MVP) is implemented** — see `CHANGELOG.md` and `docs/decisions.md`.
`REQUIREMENTS.md` §12 remains the spec of record and governs Phase 2/3 scope.
Phase 1 launched scope: FR-101–104, 201–202, 401–402, 501–504, 601–602,
701–703, 706–707, 801–802, 804, 1001–1003, 1101–1104, 1201–1202 + §6 auth;
email only, SMS behind a disabled flag.

## Maintainers

ArtRush MN. Contact via [https://artrushmn.org](https://artrushmn.org).

## License

Not yet chosen. A repository of this kind usually wants at least a license decision before any
application code is added.
