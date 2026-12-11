# ArtRush MN Volunteer Management — Non-Functional Requirements

## Document Control

| Field | Value |
|---|---|
| Version | 0.1.0 |
| Status | Draft for review |
| Owner | ArtRush MN |
| Audience | AI code generators and/or volunteer developers |
| Related | `REQUIREMENTS.md` (master: scope, roles, data model, auth, phasing, platform constraints), `FUNCTIONAL-REQUIREMENTS.md`, `ARCHITECTURE.md` |

**Scope of this document:** how well, how safely, and under what limits the system must behave. These
are the constraints an architecture must satisfy and a maintainer must be able to verify. Feature
behavior lives in `FUNCTIONAL-REQUIREMENTS.md`.

### Reading rules

- **NFR IDs are permanent.** Never renumber or reuse an ID; retire by marking `REMOVED (v0.x)` and
  leaving the row in place, so `ARCHITECTURE.md` cross-references stay resolvable.
- Every target is a **testable threshold**, not an aspiration. If a row cannot be verified by a test,
  a measurement, or a checklist item, it is not finished — propose an amendment rather than leaving it
  vague.
- **MUST / SHOULD / MAY** carry their RFC 2119 meaning as defined in `REQUIREMENTS.md`.
- Where two NFRs conflict (typically cost vs. availability, or privacy vs. grant history), the cheaper
  and more reversible option wins, and the tradeoff is recorded in `docs/decisions.md`.
- **Phase gates** are stated in `REQUIREMENTS.md` §12. Phase 1 explicitly includes NFR-11, NFR-12,
  NFR-15, NFR-20, NFR-23, NFR-24, and NFR-25.

### Reading index

| Group | IDs | Theme |
|---|---|---|
| Scale | NFR-01–04 | The explicit reason this system is allowed to be simple |
| Cost | NFR-05 | Budget target and ceiling; the strongest architectural constraint |
| Availability & performance | NFR-06–08, NFR-25 | Includes maintenance windows and serverless cold start |
| User experience & reach | NFR-09–11 | Rural connectivity, browsers, accessibility |
| Data protection | NFR-12–14, NFR-20 | Backups, retention, PII minimization, log hygiene |
| Security | NFR-15–19 | Transport, encryption, secrets, injection/CSRF, rate limiting |
| Compliance & operations | NFR-21–24 | SMS carrier rules, portability, platform choice, deployment |

## Requirements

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
| NFR-12 | Backups | Continuous point-in-time recovery (≥ 30-day window) plus a monthly full export to object storage; restore drill tested | Data loss is unrecoverable |
| NFR-13 | Retention | Keep while `active`; anonymize after configured period (default: 3 years after `last_active_at`) | Balance grant history vs privacy |
| NFR-14 | PII minimization | Collect only name, email, phone in Phase 1; no addresses, DOB, SSN, or government ID | Stated scope |
| NFR-15 | Transport security | TLS everywhere, HSTS | Baseline |
| NFR-16 | Encryption at rest | Provided by managed DB or disk encryption | Baseline |
| NFR-17 | Secrets | Server-side env/config only, never in client bundles or URLs | Baseline |
| NFR-18 | SQL injection / XSS / CSRF | Parameterized queries, output escaping, CSRF tokens | OWASP baseline |
| NFR-19 | Auth rate limiting | Yes, per account and per IP | Passwordless abuse |
| NFR-20 | PII in logs | MUST NOT be logged; mask emails/phones | Privacy |
| NFR-21 | SMS compliance | A2P 10DLC brand/campaign registration before sending marketing/broadcast SMS in the US; honor STOP/HELP | Carrier requirement |
| NFR-22 | Portability | Full data export in CSV/JSON; provider-agnostic adapters; every report readable from the export alone | No lock-in |
| NFR-23 | Platform | AWS-managed serverless services preferred over always-on compute (TR-02, TR-03), while still bounded by NFR-05 | Stated owner constraint |
| NFR-24 | Deployment | Infrastructure and application deploy with one documented command from a clean checkout | Single-maintainer constraint |
| NFR-25 | Cold start | First request after idle SHOULD complete in ≤ 1.5 s; keep deployment bundles small | NFR-08 under serverless |

### Notes on the constraints that actually bite

- **NFR-05 is the load-bearing constraint.** Most of `ARCHITECTURE.md` exists to satisfy it, and it is
  the reason non-serverless AWS is an escape hatch rather than the default.
- **NFR-01 through NFR-04 are a license to keep things simple.** Any proposal that adds infrastructure
  to handle scale the system will never see is failing NFR-05, not succeeding at engineering.
- **NFR-13 and FR-1202 interact.** Grant reporting needs historical hour totals; privacy needs
  deletion. The resolution (anonymize in place, never hard-delete) is described in
  `ARCHITECTURE.md` §6.3 and must not be "simplified" later.
- **NFR-11 and NFR-09 can conflict** — accessibility work tends to add markup and page weight. On a
  rural phone connection, meet both by keeping pages server-rendered and lean rather than dropping
  either target.
- **NFR-21 has external lead time.** It is a Phase 1 setup task even while SMS is disabled.
- **NFR-22 is a promise to the organization, not a technical feature.** No report may depend on data
  that cannot be read out of the monthly export.
