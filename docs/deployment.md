# Deployment & Rollback Runbook (production)

The deployed shape is two Lambda functions behind an API Gateway HTTP API,
26 DynamoDB tables, an outbox-dispatch/reconciler/reminders/export job, and
SES/SNS/S3 integrations (see `infra/template.yaml`). One CloudFormation stack
is the only deployment mechanism; there is no manual console editing.

## 0. Phase 1 prerequisites with external lead time (start before coding ends)

| Task | Where | Lead time | Gate |
|---|---|---|---|
| AWS account, root MFA, IAM Identity Center | AWS console | — | account |
| Verified sending domain (`artrushmn.org`) with SPF/DKIM/DMARC | SES console → Identities | hours | any email |
| **SES production access** (leave the sandbox) | SES console → Account details → request | days, human review | launch: sandbox only reaches verified addresses |
| **A2P 10DLC** brand + campaign registration, origination number | SNS/Pinpoint console + The Campaign Registry | days–weeks, fees | Phase 2 SMS only — **register in Phase 1 anyway** (§10.3, NFR-21) |
| Budget alarms | In-stack `AWS::Budgets::Budget` + SNS `AlarmTopic` | — | NFR-05 ($25 target / $200 ceiling) |

Confirm SES and SNS availability in your chosen region before locking
`AWS_REGION` (default `us-east-1`).

## 1. Build the deployment artifact

The artifact is one zip containing `handler.js`, `handler.jobs`'s module
graph, `app/`, `package.json`, `package-lock.json`, and `node_modules`
(prod deps only). Node 22+ (Lambda runtime `nodejs22.x`; TR-01).

```bash
npm ci --omit=dev
zip -r ../deploy.zip handler.js app package.json package-lock.json node_modules
# upload to the CodeS3Bucket the stack references
aws s3 cp ../deploy.zip s3://<code-bucket>/artrushmn/<git-sha>.zip
```

Keep the bundle small (§4): no dev deps, no `tests/`, no `.data/`.

## 2. Deploy

One command, reviewable, idempotent (all resources get stable logical IDs):

```bash
aws cloudformation deploy \
  --template-file infra/template.yaml \
  --stack-name artrushmn-volunteer \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides \
      Stage=prod \
      Domain=artrushmn.org \
      EmailFromAddress=volunteer@artrushmn.org \
      EmailFromName="ArtRush MN Volunteers" \
      CodeS3Bucket=<code-bucket> \
      CodeS3Key=artrushmn/<git-sha>.zip \
      SevEmail=ops@artrushmn.org
```

The app reads **all** config from environment (Lambda env vars are set by the
template; see `.env.example` for the vocabulary). The FR-1104 kill switches
default from env but live in the `Settings` table, so the admin /flags page
changes them with no redeploy. DDB table names are `${Stage}-<LogicalName>`
and the app applies `DDB_TABLE_PREFIX` (see `app/store/aws.js`, D-2026-15).

### First boot

1. Confirm `/healthz` returns `{"ok":true}` on the HTTP API invoke URL.
2. Seed an admin (idempotent) with `STORE=dynamodb` pointed at the prod tables
   — run inside the VPC-less Lambda context is unnecessary; DynamoDB is
   public-endpoint with SigV4, so from an authorized machine:
   ```bash
   AWS_REGION=us-east-1 STORE=dynamodb DDB_TABLE_PREFIX=prod- \
     node seed/seed.js
   ```
   Sign in at `/signin` as the seeded admin; the magic link appears only in
   SES — send it to yourself first.
3. Wire SES delivery notifications: SES → Verified identity → Configuration
   set / Email receiving → publish bounces/complaints to an SNS topic that
   subscribes the `/webhooks/ses` HTTPS endpoint. Without this, §10.2 bounce
   marking stays dormant (safe, degraded).
4. Flip `SMS_CHANNEL_ENABLED` remains **false** in Phase 1 (§12).
5. Set `SECURE_COOKIES=true` (it is the template default).

## 3. Rollback

Deploy is code-versioned by S3 key. Rollback = redeploy the stack with the
previous `CodeS3Key`:

```bash
aws cloudformation deploy --template-file infra/template.yaml \
  --stack-name artrushmn-volunteer --parameter-overrides \
  ... CodeS3Key=artrushmn/<previous-sha>.zip
```

Because the store is append-mostly and migrations are additive-only in
Phase 1 (new optional attributes; GSIs added, never repurposed), older code
runs against a newer table set. For a data-affecting incident, DynamoDB PITR
restore is the lever — see `docs/restore.md`. Kill switches (FR-1104) are the
first response for a misbehaving feature: flip the flag in /admin/flags, no
redeploy.

## 4. Post-change checks (run after every deploy)

- `GET /healthz` → 200; sign in end-to-end; apply → verify → approve on a
  scratch address.
- No new high-severity `npm audit` findings (CI blocks otherwise, §12).
- CloudWatch: web/jobs error alarms silent; no budget alarm.
- Outbox drains (no `pending` rows older than one dispatch interval).

## 5. Cost guardrails (NFR-05)

- Budget `MonthlyCostBudget` warns at 80% and 200% of $50 to `SevEmail`.
- DynamoDB is on-demand; scale-to-zero Lambdas; 30-day log retention. If
  spend trends up, check (in order): accidental GSI on a high-write table,
  `TransactWriteItems` volume from a retry storm, CloudWatch Logs ingestion.
- **$200/mo is a ceiling, not a target.** Investigate any month over $50.
