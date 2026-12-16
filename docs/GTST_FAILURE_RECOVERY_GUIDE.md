# GTST Failure & Recovery Guide (Scenarios A–E)

## Scenario A: Student Refreshes Browser
- **Behavior**: React restores JWT + cached `allocation` from `localStorage`, then calls `POST /api/gtst/reconnect` (with original bearer JWT).
- **Guarantee**: Central Coordinator queries `GTST_Student_Allocation`, resolves the student's permanently locked shard (`SHARD_N`), overlays any pending entries from `GTST_Answer_Journal`, and restores the exact `sessionId`, `currentPosition`, `examDeadline`, and acknowledged answers. Timer is NEVER reset.

## Scenario B: Student Internet Disconnects
- **Behavior**: Client displays offline/queued status while local idempotent retries retain the exact `X-Idempotency-Key` (`event_id`) and monotonic `answerVersion`.
- **Timer Policy**: Under existing GTST integrity rules, ordinary client-side internet disconnects do **not** pause or extend `deadline_at`. Server-side time remains authoritative. On reconnect, `/api/gtst/reconnect` resumes from server state or finalizes neatly if `deadline_at` elapsed.

## Scenario C: One Remote Shard EC2 Fails While Its RDS Remains Healthy (Option A Reality)
- **Networking Constraint**: Because VPCs overlap (`172.31.x.x`), VPC peering is disabled, and RDS `PubliclyAccessible = No`, Coordinator (`3101-ec2-2`) **cannot open direct TCP `5432` connections** to remote private RDS databases (`gtstexam-4` etc.).
- **Controlled Recovery Behavior**:
  1. Health polling marks the failed EC2 `ec2Healthy: false`, `healthyForAllocation: false` — new allocations route only to healthy shards.
  2. Existing students locked to the failed shard **keep their shard identity** and are **never** silently written to another shard's RDS.
  3. Any answer submitted during recovery is durably persisted to `GTST_Answer_Journal` (`TransactWriteItems`) and buffered in that shard's SQS FIFO queue (`syncPending: true`) before client acknowledgement.
  4. Once the failed EC2 restarts (`pm2 resurrect`), `ShardAnswerSyncWorker` automatically drains queued FIFO events idempotently into that shard's RDS.
- **Limitation**: Unseen exam questions stored solely in the offline shard's private RDS cannot be fetched by coordinator until the shard EC2 recovers (or optional AWS PrivateLink Endpoint Services are added later).

## Scenario D: One RDS PostgreSQL Database Fails
- **Detection**: Shard `/health/ready` returns `503 DATABASE_DISCONNECTED`; coordinator immediately stops new allocations to that shard.
- **Durability**:
  - When `ANSWER_JOURNAL_DRIVER=dynamodb` is active, answers acknowledged during RDS outage are already persisted in `GTST_Answer_Journal` (`record_kind="EVENT"` + `"LATEST"`) and queued in `gtst-shard<N>-sync.fifo`.
  - If `GTST_Answer_Journal` itself is unavailable (`ANSWER_JOURNAL_DRIVER=none` or DynamoDB error), coordinator **rejects with `503 ANSWER_DURABILITY_UNAVAILABLE`** and NEVER falsely tells the student the answer was saved.
- **Recovery / Replay Procedure**:
  1. Restore or replace the affected RDS instance inside its own VPC.
  2. Let `ShardAnswerSyncWorker` consume buffered SQS messages, or trigger `POST /api/gtst/reconcile/<SHARD_ID>` (Admin JWT) to replay all `PENDING` journal events idempotently using `save_versioned_exam_answer` (`WHERE answer_version < EXCLUDED.answer_version`).
  3. Replay any DLQ items (`gtst-shard<N>-dlq.fifo`) via SQS redrive task once root cause is resolved.

## Scenario E: Account 1 Central Coordinator Temporarily Fails (`3101-ec2-2`)
- **Explicit Limitation**: Because Coordinator and `SHARD_1` share one EC2 (`i-02e0571586d01db62`) with no 5th EC2, Coordinator downtime pauses new `/api/gtst/login`, `/api/gtst/allocate`, and `/api/gtst/answers` calls until PM2/EC2 restarts (**zero downtime is not claimed**).
- **Safety Guarantees**:
  - `GTST_Student_Allocation` conditional locks and `GTST_Answer_Journal` transactional records remain safe in DynamoDB (multi-AZ within `ap-southeast-2`).
  - Remote Shards `2..4` and their SQS workers do **not** duplicate sessions, move students, or corrupt RDS data.
  - On restart, Coordinator reloads shard health (`/metrics/capacity`), resumes journal writes without resetting assignments, and reconciles any `PENDING` records.
