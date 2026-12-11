# ArtRush MN Volunteer Management

Planning and specification repository for a web-based volunteer management application for
[ArtRush MN](https://artrushmn.org), a 501(c)(3) nonprofit building community arts and cultural
programming in Rush City, Minnesota.

## Contents

| File | Purpose |
|---|---|
| `REQUIREMENTS.md` | The authoritative specification. Read this first. Contains scope, functional and non-functional requirements, data model, phasing, and open questions. |
| `ARTRUSHMN.md` | Organizational background: mission, vision, guiding commitments. |

## How to use this repository

The primary consumer of these documents is an AI code generator. When generating or modifying the
application:

1. Read `REQUIREMENTS.md` in full before writing code.
2. Implement Phase 1 (MVP) only, unless Phase 2 or Phase 3 is explicitly requested.
3. Respect the MUST / MUST NOT / SHOULD / MAY language and the priority order.
4. When something is ambiguous, choose the simplest option that satisfies the MUST requirements and
   record the decision in `docs/decisions.md`.
5. Do not add features, frameworks, or dependencies beyond what `REQUIREMENTS.md` §13 allows.

## Status

The project is in the **planning** phase. No application code exists yet. See the Phasing section of
`REQUIREMENTS.md` §12 for the build order.

## Maintainers

ArtRush MN. Contact via [https://artrushmn.org](https://artrushmn.org).

## License

Not yet chosen. A repository of this kind usually wants at least a license decision before any
application code is added.
