# GTST Four-Account Architecture (`ap-southeast-2`)

## 1. Non-Negotiable Principles & Logical Topology
- **Four Independent AWS Accounts, Four EC2 Instances, Four RDS PostgreSQL Databases, One Unified React + Vite Portal.**
- **No fifth EC2 instance**: AWS Account 1 (`381183037687`) hosts both the **Central Coordinator** (PM2 `gtst-coordinator`, port `5000`) and **`SHARD_1` Backend + Shard 1 Worker** (PM2 `gtst-shard-1` on port `5001` + `gtst-worker-shard-1`) in isolated processes/environments on `3101-ec2-2` (`i-02e0571586d01db62`).
- **Option A HTTPS Networking**: All four existing default VPCs (`172.31.x.x`) remain intact without VPC peering or public RDS endpoints. Every cross-account coordinator-to-shard call runs strictly over HTTPS/TLS with replay-protected HMAC service authentication.

```text
React + Vite Portal (Single URL, VITE_MULTI_SHARD_ENABLED=true)
        | HTTPS (Bearer JWT + X-Idempotency-Key)
        v
Account 1 (381183037687) — 3101-ec2-2 (i-02e0571586d01db62)
  ├── gtst-coordinator (:5000)
  │     ├── Auth + Registration Supabase + Fee Gate (SUCCESS | PAID -> PAYMENT_NOT_COMPLETED)
  │     ├── DynamoDB: GTST_Student_Allocation (PK: student_id, SK: exam_id, GSI: session_id-index)
  │     ├── DynamoDB: GTST_Answer_Journal (PK: session_id, SK: event_key, TransactWriteItems + Streams)
  │     └── Lambda Stream Router (GTSTAnswerJournalStreamRouter) -> 4x Per-Shard SQS FIFO + DLQ
  ├── gtst-shard-1 (:5001) + gtst-worker-shard-1 ──> Local VPC TLS :5432 ──> gtst-account2-db
  |
  ├── HTTPS (HMAC + Request-ID + Timestamp) ──> Account 2 (188820299413) Ranjith-ec2-4 ──> gtstexam-4
  ├── HTTPS (HMAC + Request-ID + Timestamp) ──> Account 3 (Placeholder SHARD_3) ────────> Shard 3 RDS
  └── HTTPS (HMAC + Request-ID + Timestamp) ──> Account 4 (Placeholder SHARD_4) ────────> Shard 4 RDS
```

## 2. DynamoDB Coordination & SQS Synchronization Pipeline
1. **Atomic Student Allocation (`GTST_Student_Allocation`)**: Conditional `PutItem` (`attribute_not_exists(student_id) AND attribute_not_exists(exam_id)`) locks one student + exam to one canonical shard (`SHARD_1`..`SHARD_4`). Capacity-based selection (`selectHealthyShard()`) uses health probe metrics and `ALLOCATION_TARGET_PER_SHARD=25` starting policy rather than blind round-robin.
2. **Atomic Transactional Answer Journal (`GTST_Answer_Journal`)**: `AnswerJournalService.writeJournalRecord()` executes DynamoDB `TransactWriteItems`, writing both:
   - Immutable event item (`EVENT#<question_id>#<version>#<event_id>`, `record_kind="EVENT"`), and
   - Monotonic latest-answer state item (`LATEST#<question_id>`, `record_kind="LATEST"`, condition `attribute_not_exists(session_id) OR answer_version < :new_ver`).
   Note: DynamoDB and PostgreSQL are **not** claimed as one atomic 2PC distributed transaction; DynamoDB is the authoritative durable recovery record, while shard RDS databases receive events asynchronously/idempotently.
3. **DynamoDB Streams -> Lambda -> Per-Shard SQS FIFO -> Shard Worker**:
   - [`infra/lambda/answerJournalStreamRouter.js`](../infra/lambda/answerJournalStreamRouter.js) processes `INSERT` stream records (`record_kind="EVENT"`) and dispatches strictly to `gtst-shard{1..4}-sync.fifo` with `MessageGroupId = session_id` and `MessageDeduplicationId = event_id`.
   - [`backend/src/workers/shardAnswerSyncWorker.js`](../backend/src/workers/shardAnswerSyncWorker.js) polls only its own shard queue (`gtst-shard{N}-sync.fifo`), rejects cross-shard messages (`CROSS_SHARD_MESSAGE_REJECTED`), runs version-gated PostgreSQL upserts (`save_versioned_exam_answer(..., p_bypass_lease := true)`), and deletes the SQS receipt only after PostgreSQL commits.

## 3. Preserved Examination Mechanics & Fee Gate
- Sequential 1-question-at-a-time navigation, 60-MCQ structure, `60s`/question & 60-minute overall cap, immutable `exam_attempt_questions`, single-device leases, and server-authoritative timers remain intact ([`backend/sql/017_sequential_attempts.sql`](../backend/sql/017_sequential_attempts.sql), [`backend/sql/031_multishard_allocation_and_answer_versioning.sql`](../backend/sql/031_multishard_allocation_and_answer_versioning.sql)).
- [`gtst.controller.js`](../backend/src/controllers/gtst.controller.js) strictly enforces `VERIFIED_PAYMENT_STATUSES = Set(["SUCCESS", "PAID"])`, returning HTTP `403` `PAYMENT_NOT_COMPLETED` for all other/missing statuses and failing closed (`503 REGISTRATION_SERVICE_UNAVAILABLE`) if Registration Supabase is unreachable during new login—while active authenticated sessions keep working via `/api/gtst/heartbeat` and `/api/gtst/reconnect`.

## 4. Account 1 Co-Residency Resource Budget (`3101-ec2-2`, `m7i-flex.large`)
- **Instance**: `2 vCPU`, `8 GiB RAM` split into `gtst-coordinator` (`max_memory_restart: 1500M`), `gtst-shard-1` (`max_memory_restart: 1500M`), and `gtst-worker-shard-1` (`max_memory_restart: 512M`) via [`deploy/pm2/ecosystem.coordinator-shard1.config.cjs`](../deploy/pm2/ecosystem.coordinator-shard1.config.cjs).
- `SHARD_1` defaults to `SHARD_1_WEIGHT=0.7` so coordinator orchestration traffic does not overload co-resident `SHARD_1` execution. `db.t4g.micro` (`1 GiB RAM`, ~85–112 max PG connections) caps shard backend `RDS_POOL_MAX=10` and worker `SQS_WORKER_POOL_MAX=4`.
