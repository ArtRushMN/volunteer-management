# ArtRush MN Volunteer Management

Planning and specification repository for a web-based volunteer management application for
[ArtRush MN](https://artrushmn.org), a 501(c)(3) nonprofit building community arts and cultural
programming in Rush City, Minnesota.

## Contents

| File | Purpose |
|---|---|
| `REQUIREMENTS.md` | The master specification. Read this first. Scope, goals, non-goals, roles, data model, authentication, integrations, constraints, phasing, and platform constraints (TR-01–TR-03). |
| `FUNCTIONAL-REQUIREMENTS.md` | What the system does. FR-101–FR-1203 across twelve areas: intake, profile, events, signup, assignment, reminders, check-in, communications, reporting, admin, privacy. |
| `NON-FUNCTIONAL-REQUIREMENTS.md` | How well it must behave. NFR-01–NFR-25 with testable targets: scale, cost, accessibility, security, retention, compliance, platform. |
| `ARCHITECTURE.md` | How to build it. JavaScript/Node.js on AWS serverless (Lambda, DynamoDB, API Gateway, Cognito, SES/SNS): deployment topology, module map, data invariants, notification pipeline, testing strategy, risks, escape hatch, and cost model. |
| `ARTRUSHMN.md` | Organizational background: mission, vision, guiding commitments. |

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

The project is in the **planning** phase. No application code exists yet. See the Phasing section of
`REQUIREMENTS.md` §12 for the build order.

## Maintainers

ArtRush MN. Contact via [https://artrushmn.org](https://artrushmn.org).

## License

Not yet chosen. A repository of this kind usually wants at least a license decision before any
application code is added.
