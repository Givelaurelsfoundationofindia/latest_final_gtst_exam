# GTST Phase E Deployment Readiness & Cutover Dossier (`ap-southeast-2`)

> **Readiness Gate**: **NOT APPROVED FOR DEPLOYMENT YET.**  
> Phase B (AWS CLI + 4 read-only profiles) and Phase C (live resource inspection of `gtst-account1..4`) must complete first, and all `[UNRESOLVED BLOCKER]` entries below must be filled with verified AWS inspection values.

---

## 1. Updated AWS Resource Inventory

| Canonical ID | Role | Account ID | Region | EC2 Instance | VPC | RDS PostgreSQL | Verification Status |
|---|---|---|---|---|---|---|---|
| **`SHARD_1`** | Central Coordinator + Shard 1 | `381183037687` | `ap-southeast-2` | `3101-ec2-2` (`i-02e0571586d01db62`, Priv `172.31.47.246`, `m7i-flex.large`) | `vpc-0bc42038f3379cba3` | `gtst-account2-db` (`db.t4g.micro`, `ap-southeast-2b`, DB `postgres`, user `gtstadmin`, `5432`, Public `No`) | EC2/RDS names from console screenshots; live SGs/Subnets/NACLs/Endpoints pending Phase C |
| **`SHARD_2`** | Shard 2 | `188820299413` | `ap-southeast-2` | `Ranjith-ec2-4` (`i-0943d348b7615dea7`, Pub `3.26.232.65`, Priv `172.31.47.40`, `m7i-flex.large`) | `vpc-0a7298acb600171f2` | `gtstexam-4` (`db.t4g.micro`, `ap-southeast-2b`, DB `postgres`, user `gtstadmin`, `5432`, Public `No`) | EC2/RDS names from console screenshots; live SGs/Subnets/NACLs/Endpoints pending Phase C |
| **`SHARD_3`** | Shard 3 | `[UNRESOLVED]` | `ap-southeast-2` | `[UNRESOLVED]` | `[UNRESOLVED]` | `[UNRESOLVED]` | **Unresolved Blocker** (pending Account 3 read-only profile / inspection) |
| **`SHARD_4`** | Shard 4 | `[UNRESOLVED]` | `ap-southeast-2` | `[UNRESOLVED]` | `[UNRESOLVED]` | `[UNRESOLVED]` | **Unresolved Blocker** (pending Account 4 read-only profile / inspection) |

---

## 2. Account-by-Account Deployment Checklist (Pre-Execution Gate)
- **Account 1 (`381183037687`) — Coordinator + `SHARD_1`**:
  - [ ] Confirm existing DynamoDB / SQS / Lambda objects via Phase C (avoid duplicate naming).
  - [ ] Provision Secrets Manager secrets (`gtst/central/*`, `gtst/shard1/*`).
  - [ ] Apply Migration `031` cleanly to `gtst-account2-db` after RDS snapshot verification.
  - [ ] Deploy separated PM2 processes via [`deploy/pm2/ecosystem.coordinator-shard1.config.cjs`](../deploy/pm2/ecosystem.coordinator-shard1.config.cjs) (`gtst-coordinator` `:5000`, `gtst-shard-1` `:5001`, `gtst-worker-shard-1`).
  - [ ] Build & deploy single unified React + Vite frontend (`VITE_MULTI_SHARD_ENABLED=true`, `VITE_SAME_ORIGIN_API=true`).
- **Account 2 (`188820299413`) — `SHARD_2`**:
  - [ ] Verify `gtstexam-4` backup snapshot and SG inbound `5432` restricted to `vpc-0a7298acb600171f2` (`Ranjith-ec2-4` SG only).
  - [ ] Apply Migration `031` to `gtstexam-4`.
  - [ ] Attach [`deploy/iam/shard-backend-secrets-cloudwatch-policy.json`](../deploy/iam/shard-backend-secrets-cloudwatch-policy.json) (`sts:AssumeRole` scoped to `gtst-shard2-sqs-worker-role`).
  - [ ] Configure TLS certificate on HTTPS domain for `3.26.232.65` and launch [`deploy/pm2/ecosystem.shard-worker.config.cjs`](../deploy/pm2/ecosystem.shard-worker.config.cjs).
- **Account 3 (`SHARD_3`) & Account 4 (`SHARD_4`)**:
  - [ ] **BLOCKED**: Populate verified Account IDs, EC2 IDs, HTTPS domains, VPC SGs, and RDS endpoints from Phase C inspection before filling `account3-backend.env` and `account4-backend.env`.

---

## 3. IAM Trust, Permissions & Repo-to-AWS Gap Audit
- **Verified Policies**:
  - [`deploy/iam/central-dynamodb-sqs-cloudwatch-policy.json`](../deploy/iam/central-dynamodb-sqs-cloudwatch-policy.json) grants Account `381183037687` least-privilege access to `GTST_Student_Allocation`, `GTST_Answer_Journal`, `gtst-shard{1..4}-sync.fifo`, and `gtst-shard{1..4}-dlq.fifo`.
  - [`deploy/iam/cross-account-sqs-consumer-role-policy.json`](../deploy/iam/cross-account-sqs-consumer-role-policy.json) requires `sts:ExternalId` condition and restricts each shard EC2 worker strictly to reading/deleting its own shard FIFO queue.
- **Discrepancies Found in Repo IaC (`cloudformation-multishard-core.yaml`) That Must Be Completed Before Phase E Deploy**:
  1. [`deploy/aws/cloudformation-multishard-core.yaml`](../deploy/aws/cloudformation-multishard-core.yaml) currently defines `Shard2SqsWorkerRole` and `Shard1DlqAlarm`/`Shard2DlqAlarm` ONLY — **missing `Shard3SqsWorkerRole`, `Shard4SqsWorkerRole`, `Shard3DlqAlarm`, and `Shard4DlqAlarm`**.
  2. `AnswerJournalStreamRouterLambda` currently contains a placeholder `ZipFile` stub (`lines 226–229`) referencing replacement during packaged deploy; packaging/S3 deployment of [`infra/lambda/answerJournalStreamRouter.js`](../infra/lambda/answerJournalStreamRouter.js) must be parameterized before stack create/changeset.
  3. Cleanly ensure `ANSWER_SYNC_SQS_URL` / `ANSWER_SYNC_DLQ_URL` single-queue env fallback is **left unset** in all production `.env` files so only the 4 isolated FIFO queues operate (avoiding any competing single-queue topology).

---

## 4. DynamoDB & Four-Queue SQS FIFO Resource Mapping

| Resource Type | Resource Name (Account `381183037687`) | Key / Topology Specification | Status |
|---|---|---|---|
| DynamoDB Table A | `GTST_Student_Allocation` | PK: `student_id` (`S`), SK: `exam_id` (`S`), GSI: `session_id-index`, `PAY_PER_REQUEST`, PITR | Matches [`studentAllocationRegistry.js`](../backend/src/sharding/studentAllocationRegistry.js) |
| DynamoDB Table B | `GTST_Answer_Journal` | PK: `session_id` (`S`), SK: `event_key` (`S`), Stream: `NEW_AND_OLD_IMAGES`, `PAY_PER_REQUEST`, PITR | Matches [`answerJournalService.js`](../backend/src/sharding/answerJournalService.js) (`TransactWriteItems`) |
| SQS FIFO + DLQ #1 | `gtst-shard1-sync.fifo` -> `gtst-shard1-dlq.fifo` | Isolated `SHARD_1`, `MessageGroupId=session_id`, `maxReceiveCount=5`, 14d DLQ retention | Active (`SHARD_1_SQS_URL`) |
| SQS FIFO + DLQ #2 | `gtst-shard2-sync.fifo` -> `gtst-shard2-dlq.fifo` | Isolated `SHARD_2`, cross-account IAM assume-role polling | Active (`SHARD_2_SQS_URL`) |
| SQS FIFO + DLQ #3 | `gtst-shard3-sync.fifo` -> `gtst-shard3-dlq.fifo` | Isolated `SHARD_3`, cross-account IAM assume-role polling (Account ID pending) | Queue template ready; role pending Account 3 ID |
| SQS FIFO + DLQ #4 | `gtst-shard4-sync.fifo` -> `gtst-shard4-dlq.fifo` | Isolated `SHARD_4`, cross-account IAM assume-role polling (Account ID pending) | Queue template ready; role pending Account 4 ID |

---

## 5. CloudFormation Change-Set Plan (Dry-Run Only — Do Not Execute Without Approval)
Once Phase C confirms no conflicting existing resources and `Account3Id`/`Account4Id` + S3 Lambda bundle parameters are added:
```bash
aws cloudformation create-change-set \
  --region ap-southeast-2 --profile gtst-account1 \
  --stack-name gtst-multishard-core \
  --change-set-name gtst-phase-e-init \
  --change-set-type CREATE \
  --template-body file://deploy/aws/cloudformation-multishard-core.yaml \
  --capabilities CAPABILITY_NAMED_IAM \
  --parameters ParameterKey=Account2Id,ParameterValue=188820299413 ...
```
Inspect `describe-change-set` resource additions line-by-line before asking operator approval for `execute-change-set`.

---

## 6. Estimated Monthly AWS Costs (`ap-southeast-2`, Marked as Estimates Before Tax)
> **Estimate Disclaimer**: Approximate pricing ranges based on standard AWS `ap-southeast-2` On-Demand rates assuming no pre-existing Savings Plans / Free Tier coverage; verify via AWS Pricing Calculator / live Cost Explorer.

- **Existing 4× EC2 (`m7i-flex.large`, 24×7)**: **~\$290–\$300/month** estimated total *(or ~\$15–\$30/month if stopped outside exam windows)*. **\$0 extra EC2 cost** (no 5th EC2).
- **Existing 4× RDS (`db.t4g.micro`, Single-AZ, 20 GB gp3 + backups)**: **~\$60–\$65/month** estimated total outside Free Tier.
- **New DynamoDB (`GTST_Student_Allocation` + `GTST_Answer_Journal`, On-Demand + PITR + Streams)**: **~\$1–\$4/month** estimated for 100–500 student sessions (~60 answers + retries each).
- **New SQS FIFO (4 Queues + 4 DLQs, `WaitTimeSeconds=20` long polling) + Lambda Router**: **~\$0.50–\$3/month** estimated (long polling minimizes empty receives).
- **Secrets Manager (coordinator + 4 shards) + CloudWatch Custom Metrics/Alarms**: **~\$6–\$12/month** estimated (~$\$0.40$/secret + custom metrics/alarms).
- **Option A HTTPS Networking (`ap-southeast-2` inter-account API HTTPS)**: **~\$0–\$5/month** estimated (**\$0** PrivateLink/NAT charges unless optional cross-account RDS PrivateLink is later requested, which would add ~\$85–\$130/month if running 24×7).

---

## 7. Database Migration (`031`) & Backup Plan (Zero Destructive SQL)
1. **Verify Baseline Backups**: Confirm automated RDS snapshot + take an explicit pre-migration manual RDS snapshot on all 4 DBs (`gtst-account2-db`, `gtstexam-4`, Shard 3 DB, Shard 4 DB).
2. **Verify Schema Version (`001`–`030`)**: Query existing `information_schema.tables` and `exam_sessions`/`exam_answers` columns cleanly via read-only `SELECT` before touching schema.
3. **Apply Forward Additive Migration `031`** (only after explicit DB owner approval): Execute [`backend/sql/031_multishard_allocation_and_answer_versioning.sql`](../backend/sql/031_multishard_allocation_and_answer_versioning.sql) (`ADD COLUMN IF NOT EXISTS`, additive tables, `save_versioned_exam_answer()` RPC — zero `DROP` or `TRUNCATE`).
4. **Post-Apply Check**: Verify `exam_sessions.shard_id`, `exam_answers.answer_version`, unique index `(session_id, event_id)`, and `rds_app_role.sql` execute permissions.

---

## 8. Rollback Plan
See [`docs/GTST_ROLLBACK_GUIDE.md`](./GTST_ROLLBACK_GUIDE.md):
- Immediate revert: Set `VITE_MULTI_SHARD_ENABLED=false` (returns frontend to `/api/exam/*`), drain `gtst-shard{1..4}-sync.fifo`, verify zero `PENDING` rows via `POST /api/gtst/reconcile/<SHARD_ID>`, and revert PM2 processes cleanly without losing any `exam_sessions` / `exam_answers` rows.

---

## 9. Staging Validation & Concurrency Test Plan (Pre-Cutover)
1. Run real PostgreSQL concurrency suite against staging PostgreSQL with `TEST_DATABASE_URL` configured (`node --test backend/test/realConcurrency.test.js` — un-skips tests `69`–`81`).
2. Validate end-to-end staging tests across all 4 shards:
   - Strict payment gate (`SUCCESS`/`PAID` pass; `PENDING`/`FAILED`/`UNPAID`/`NULL` fail `PAYMENT_NOT_COMPLETED`; direct `/api/exam/*` calls blocked without gateway HMAC signature).
   - `TransactWriteItems` -> DynamoDB Stream -> Lambda -> `gtst-shard{1..4}-sync.fifo` -> RDS idempotency.
   - Scenario A (EC2 down -> `SHARD_N` identity preserved, answers buffered in journal/SQS), Scenario B (RDS down -> journal buffering + `/api/gtst/reconcile`), Scenario C (Coordinator restart telemetry/continuity), Scenario D (student disconnect timer continuity).
3. Install `k6` and execute progressive staging load tests (`25 -> 50 -> 100 -> 150` VUs) via [`test/load/gtst-multishard-k6.js`](../test/load/gtst-multishard-k6.js). **Do not claim 100-concurrent readiness until all tiers pass.**

---

## 10. Final Production Cutover Checklist (All Gated by Explicit Approvals)
- [ ] Phase B (`aws` CLI + `gtst-account1..4` caller identities verified)
- [ ] Phase C (Sanitized AWS resource inspection saved under `docs/aws-inspection/`)
- [ ] Unresolved `SHARD_3`, `SHARD_4`, RDS endpoint, SG, and HTTPS domain placeholders filled
- [ ] `cloudformation-multishard-core.yaml` updated with `Shard3SqsWorkerRole`, `Shard4SqsWorkerRole`, `Shard3DlqAlarm`, `Shard4DlqAlarm`, and packaged Lambda deployment
- [ ] Account 1 CloudFormation change-set reviewed & approved by owner
- [ ] All 4 RDS pre-migration snapshots verified + Migration `031` approved & applied
- [ ] Staging `TEST_DATABASE_URL` concurrency + failure-recovery + `k6` (25/50/100/150 VUs) passed
- [ ] Explicit final go-live sign-off from owner before switching production DNS / frontend env
