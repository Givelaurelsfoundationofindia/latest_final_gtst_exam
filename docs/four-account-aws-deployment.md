# GTST Four-AWS-Account Multi-Shard Deployment, Networking & Failover Runbook (`ap-southeast-2`)

> **Important**: Never run live infrastructure changes, credential rotations, or production RDS migrations without explicit operator approval. Use placeholders in environment files and store secrets in AWS Secrets Manager.

---

## 1. Final Multi-Shard Architecture

```text
Student Browser (Single React + Vite URL, VITE_MULTI_SHARD_ENABLED=true)
        | HTTPS
        v
Central GTST API / Allocation Layer
  ├── Auth + Registration + Payment Check (REQUIRE_GTST_PAYMENT_VERIFIED=true)
  ├── DynamoDB: GTST_Student_Allocation (PK: student_id, SK: exam_id)
  ├── DynamoDB: GTST_Answer_Journal (PK: session_id, SK: event_key) + SQS/DLQ
  └── Health Monitor (/health, /health/ready, /metrics/capacity)
        ├──> Account 1: 3101-ec2-1 (i-0f48fa955c927be9a) ---> TLS :5432 gtst-account1-db
        ├──> Account 2: 3101-ec2-2 (i-02e0571586d01db62) ---> TLS :5432 gtst-account2-db
        ├──> Account 3: Ranjith-Kumar-Vadla-ec2-3 (i-057fd769593ce0c08) ---> TLS :5432 gtstexam-3
        └──> Account 4: Ranjith-ec2-4 (i-0943d348b7615dea7) ---> TLS :5432 gtstexam-4
```

---

## 2. Overlapping VPC CIDR Warning & Cross-Account Networking (`ap-southeast-2`)

Observed EC2 private IPs in your inventory:
- Account 1 (`vpc-0a8886891978fc1cd`): `172.31.47.253`
- Account 2 (`vpc-0bc42038f3379cba3`): `172.31.47.246`
- Account 3 (`vpc-0bf6f60516c74ddff`): `172.31.42.222`
- Account 4 (`vpc-0a7298acb600171f2`): `172.31.47.40`

Because all 4 default VPCs appear to share `172.31.0.0/16` (and Accounts 1, 2, and 4 share `172.31.32.0/20`), **verify the actual CIDR blocks first**:

```bash
aws ec2 describe-vpcs --region ap-southeast-2 --query "Vpcs[*].[VpcId,CidrBlock]" --output table
```

### Option A — Keep Current VPCs + AWS PrivateLink (Recommended When CIDRs Overlap)
1. **Standard traffic**: Central API communicates with `SHARD_1_BACKEND_URL`..`SHARD_4_BACKEND_URL` over HTTPS (Nginx TLS + `X-GTST-Gateway-Signature` HMAC).
2. **Cross-account RDS failover (Scenario A — EC2 fails, RDS healthy)**:
   - In the Shard account, place an **Internal Network Load Balancer (NLB)** targeting the private IP of the Shard RDS on **TCP `5432`** (keeping RDS `PubliclyAccessible = false`), expose it as a **VPC Endpoint Service**, and whitelist the Central Account Principal ARN.
   - In the Central Account, create an **Interface VPC Endpoint (`com.amazonaws.vpce.ap-southeast-2.<id>`)**, restrict its Security Group to outbound TCP `5432` to the endpoint ENI, and test DNS + TLS connectivity:
     ```bash
     pg_isready -h <endpoint-dns-name> -p 5432
     ```
   - Only after `psql "postgresql://<user>:<pass>@<endpoint-dns-name>:5432/postgres?sslmode=verify-full&sslrootcert=/srv/gtst/app/backend/certs/global-bundle.pem" -c "SELECT 1"` succeeds, set:
     - `SHARD_2_FAILOVER_DB_URL=...`
     - `SHARD_2_DIRECT_DB_FAILOVER_VERIFIED=true`

### Option B — Non-Overlapping Custom VPCs (`10.1.0.0/16`..`10.4.0.0/16`) + 6-Connection Full-Mesh VPC Peering
Only valid if resources are placed into distinct non-overlapping CIDRs (`10.1.0.0/16`, `10.2.0.0/16`, `10.3.0.0/16`, `10.4.0.0/16`):
1. Create **6 peering connections** (`1↔2`, `1↔3`, `1↔4`, `2↔3`, `2↔4`, `3↔4`) because VPC peering is non-transitive.
2. Accept each peering connection in the peer AWS account.
3. Update route tables in all subnets on both sides (`Destination: peer CIDR -> pcx-xxxx`).
4. Update RDS Security Groups to allow TCP `5432` **only** from approved peer EC2 private subnet/SG CIDRs.

---

## 3. Provisioning Central Durable Stores (In Designated Coordinator Account, `ap-southeast-2`)

### 3.1 DynamoDB Tables
1. **`GTST_Student_Allocation`** (On-Demand `PAY_PER_REQUEST`):
   - Partition Key: `student_id` (`S`)
   - Sort Key: `exam_id` (`S`)
   - Optional GSI `session_id-index`: Partition Key `session_id` (`S`)
2. **`GTST_Answer_Journal`** (On-Demand `PAY_PER_REQUEST`, Point-in-Time Recovery enabled):
   - Partition Key: `session_id` (`S`)
   - Sort Key: `event_key` (`S`)

### 3.2 SQS FIFO Retry & Dead-Letter Queues
1. `gtst-answer-dlq.fifo` (FIFO, ContentBasedDeduplication=false, retention 14 days).
2. `gtst-answer-sync.fifo` (FIFO, RedrivePolicy -> `gtst-answer-dlq.fifo`, `maxReceiveCount=5`).

### 3.3 IAM Roles
- Attach [`deploy/iam/central-dynamodb-sqs-cloudwatch-policy.json`](../deploy/iam/central-dynamodb-sqs-cloudwatch-policy.json) to the Central API EC2 Instance Profile (uses IMDSv2 automatically via [`awsSigV4Client.js`](../backend/src/sharding/awsSigV4Client.js)).
- Attach [`deploy/iam/shard-backend-secrets-cloudwatch-policy.json`](../deploy/iam/shard-backend-secrets-cloudwatch-policy.json) to each Shard EC2 Instance Profile.

---

## 4. Database Migrations & Deployment Steps (Per Account 1–4)

1. **Apply SQL Migration `031` cleanly on each Shard RDS (`postgres`)**:
   - Ensure migrations `001`–`030` are already applied, then execute [`backend/sql/031_multishard_allocation_and_answer_versioning.sql`](../backend/sql/031_multishard_allocation_and_answer_versioning.sql).
   - Keep `RDS_POOL_MAX=12` per `db.t4g.micro` backend so connection overhead remains safe (~85–112 max connections on 1 GiB RAM).
2. **Deploy Backend on Accounts 1–4 (`deploy/env/account<N>-backend.env.example`)**:
   - Place `backend/.env` (`chmod 600`), install production dependencies (`npm ci --omit=dev`), and start/restart with PM2 (`deploy/pm2/ecosystem.config.cjs`).
   - Verify `/health`, `/health/ready`, and `/metrics/capacity` return HTTP `200` on each host.
3. **Deploy Central GTST API & Unified React Portal**:
   - Configure `deploy/env/central-api.env.example` and build React frontend using `deploy/env/frontend.env.example` (`VITE_MULTI_SHARD_ENABLED=true`, `VITE_SAME_ORIGIN_API=true`).
   - Verify `GET /api/gtst/backends/status` (with Admin JWT) shows all 4 shards `healthyForAllocation: true`.

---

## 5. Failover, Reconciliation & Rollback Procedures

- **Scenario A (Account 2 EC2 Down)**:
  1. `ShardOrchestrator` marks `shard-2` `ec2Healthy: false, healthyForAllocation: false`.
  2. Existing `shard-2` students call `/api/gtst/reconnect` or `/api/gtst/recovery/:sessionId`.
  3. If `SHARD_2_DIRECT_DB_FAILOVER_VERIFIED=true`, recovery queries Account 2 RDS directly while keeping the exact `session_id` and `deadline_at`; otherwise answers are buffered durably in `GTST_Answer_Journal` + SQS.
- **Scenario B (Account 2 RDS Down)**:
  1. Writes to RDS 2 halt immediately (`dbConnected: false`).
  2. Answers acknowledged during outage remain in `GTST_Answer_Journal`.
  3. After RDS 2 is restored/replaced, call `POST /api/gtst/reconcile/shard-2` (Admin JWT) to replay all `PENDING` events idempotently via `save_versioned_exam_answer(..., p_bypass_lease=true)` and verify zero failed/pending rows before re-enabling traffic.
- **Rollback**:
  - **Application/Frontend**: Set `VITE_MULTI_SHARD_ENABLED=false` and redeploy single-node frontend/backend; all legacy `/api/exam/*` routes and tables (`001`–`030`) remain untouched and backward-compatible.
  - **Database (only during maintenance window with zero active attempts)**: Apply [`backend/sql/rollback/031_multishard_allocation_and_answer_versioning_rollback.sql`](../backend/sql/rollback/031_multishard_allocation_and_answer_versioning_rollback.sql).

---

## 6. Known Limitations & Estimated AWS Monthly Cost (`ap-southeast-2`)

- **Known Limitations**:
  - `k6` load testing at 25/50/100/150 concurrent VUs must be executed against live `m7i-flex.large` + `db.t4g.micro` hosts using [`test/load/gtst-multishard-k6.js`](../test/load/gtst-multishard-k6.js) before claiming production throughput guarantees (`db.t4g.micro` bursts CPU credits and caps PostgreSQL connections around ~85–112).
  - HTTP gateway forwarding without cross-account PrivateLink cannot query a shard's RDS directly if that shard's EC2 fails — it protects new answers via `GTST_Answer_Journal` until EC2 recovery or PrivateLink is enabled.
  - Registration data across independent shards assumes either a shared Registration lookup (`REGISTRATION_SUPABASE_*`) or pre-synced `registrations` tables; RDS databases across the 4 accounts do not auto-replicate among themselves.
- **Estimated AWS Monthly Cost (`ap-southeast-2`, Sydney — approximations before tax/discounts)**:
  - 4 × EC2 `m7i-flex.large`: ~\$290–\$300/mo if running 24×7 (or ~\$15–\$30/mo for scheduled exam windows only)
  - 4 × RDS `db.t4g.micro` (Single-AZ, 20 GB gp3 each): ~\$60–\$65/mo outside Free Tier
  - DynamoDB (`GTST_Student_Allocation` + `GTST_Answer_Journal`, On-Demand): ~\$1–\$3/mo
  - SQS FIFO + DLQ + CloudWatch Custom Metrics: ~\$6–\$10/mo
  - Networking: ~\$1–\$5/mo over HTTPS, OR ~\$95–\$130/mo if 4 × PrivateLink Endpoint Services + NLBs remain active 24×7 (or ~\$5/mo if created for exam weekends only)
