# Restore Runbook (NFR-12 — drill this quarterly, minimum; monthly export runs automatically)

Two independent recovery layers:

1. **Continuous PITR** on every DynamoDB table (35-day window). RPO ≈
   minutes, RTO ≤ 1 h.
2. **Monthly full export to S3** — every table as JSON under
   `s3://<ExportBucket>/exports/<YYYY-MM-DD>/<Table>.json`, written by the
   jobs Lambda on the 1st at 03:00 UTC. This is also the anti-lock-in
   artifact (NFR-22): anything a report can show, the export can reproduce.

## Which layer to use

| Situation | Use |
|---|---|
| Operator error / bad deploy corrupted rows (last ≤35 days) | PITR to just-before the event |
| A single table needs reverting | PITR restore that table; app can run against restored names for read-repair, or swap alias (below) |
| >35 days lost / account-level disaster / region migration | Recreate stack, replay monthly export |
| One person's record damaged | `GET /admin/people/:id/export` JSON from the app, or export snapshot → manual re-enter |

## PITR restore (point-in-time)

1. Decide the restore point (UTC). If a deploy caused it, align with the
   CloudTrail/CloudWatch evidence.
2. For each affected table `prod-<Table>`:
   ```bash
   aws dynamodb restore-table-to-point-in-time \
     --source-table-name prod-<Table> \
     --target-table-name prod-<Table>-pitr-$(date +%Y%m%d) \
     --use-earliest-restorable-time false \
     --restore-date-time "2026-12-01T14:30:00Z"
   ```
   (Or console → table → Backups → Restore.) PITR restore is isolated: it
   never touches the live table.
3. Decide the swap:
   - **Read-repair (preferred):** leave production tables in place; copy the
     specific missing/damaged items back with a small script using
     `BatchWriteItem` (idempent Puts). Audit the action (someone files the
     `AuditEvent` via /admin if applicable).
   - **Full alias swap (large loss):** tear down the stack **with
     `DeletionPolicy: Retain` behavior on tables is not in the MVP template —
     never delete the stack in this path.** Instead: redeploy the stack with
     `Stage` unchanged, but first rename live tables out of the way is NOT
     supported by DynamoDB. The supported swap: create the stack fresh with a
     new `Stage` prefix pointing at the restored tables — this requires the
     one-off `DDB_TABLE_PREFIX` value matching the restored names, and is the
     reason all table names are `${Stage}-<LogicalName>` and the app applies
     `DDB_TABLE_PREFIX` as configuration rather than a constant.
4. Re-verify: `/healthz`, sign-in, one apply→verify→approve→signup→check-in
   happy path, `/admin/reports` shows expected hours.

## Export replay (full rebuild)

```bash
# 1. Recreate infrastructure
aws cloudformation deploy --template-file infra/template.yaml --stack-name \
  artrushmn-volunteer --capabilities CAPABILITY_IAM --parameter-overrides ...

# 2. For the most recent export/<date>/ prefix:
aws s3 cp s3://<ExportBucket>/exports/<date>/ ./snapshot --recursive
# 3. Load each <Table>.json back (Put is idempotent; conditional puts are
#    safe because snapshot items carry their original keys). Use:
STORE=dynamodb DDB_TABLE_PREFIX=prod- node scripts/load-snapshot.js snapshot/
```

`scripts/load-snapshot.js` loads the JSON files via the same store adapter
the app uses (`STORE=dynamodb`), with idempotent puts on the original keys —
a partial run can be re-run. The drill is still how you prove it works.

## Drill checklist (execute quarterly; keep a copy of the completed list under `docs/drills/`)

- [ ] Date / operator:
- [ ] Pick a table + timestamp at random (not the one you always test).
- [ ] PITR restore to a `*-pitr-*` table completes; row count sane vs source.
- [ ] Spot-check 3 items (one Person, one Signup, one Outbox row) match the
      source at the chosen timestamp.
- [ ] Export replay path exercised on a scratch `Stage=drill` stack: latest
      monthly export loaded; `/healthz` green; sign in works (magic link via
      SES sandbox to a verified test address).
- [ ] Anything the docs got wrong: fix the docs the same day.

## What is NOT in the backup story (and why it's acceptable)

- Sessions / tokens / rate-limit buckets (`Session`, `SignInToken`,
  `VerifyToken`, `RateLimit`, `Idempotency`) are ephemeral with TTLs — a
  restore logs everyone out; that is the intended behavior.
- CloudWatch logs: 30-day retention; export anything worth keeping (audit
  trail lives in DynamoDB `AuditEvent`, which **is** exported).
- S3 export bucket has versioning on; delete protection is the operator's
  bucket policy.
