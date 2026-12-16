# GTST Security & IAM Architecture

## 1. Security Controls Implemented
- **Transport Encryption (HTTPS/TLS)**:
  - Coordinator-to-shard calls enforce `https:` in production ([`shardOrchestrator.js`](../backend/src/sharding/shardOrchestrator.js)) except explicit localhost loopback (`127.0.0.1:5001`) for co-resident `SHARD_1` on `3101-ec2-2`.
  - RDS PostgreSQL connections require TLS (`RDS_SSL_REJECT_UNAUTHORIZED=true` + `/srv/gtst/app/backend/certs/global-bundle.pem`). All RDS instances keep `PubliclyAccessible = No`.
- **Service-to-Service Auth & Replay Protection** ([`internalGatewayAuth.js`](../backend/src/middleware/internalGatewayAuth.js)):
  - Outgoing coordinator requests attach `X-GTST-Shard-Id`, `X-GTST-Request-Id` (UUID), `X-GTST-Gateway-Timestamp`, and `X-GTST-Gateway-Signature` (`HMAC-SHA256` over method, path, timestamp, request ID, SHA-256 of body).
  - Shard middleware verifies constant-time signatures (`crypto.timingSafeEqual`), enforces a `SHARD_SERVICE_TOKEN_TTL_SECONDS` (`60s`) window, and blocks replayed `X-GTST-Request-Id` nonces (`409 GATEWAY_REPLAY_DETECTED`).
- **Role & Shard Boundary Isolation**:
  - Separate `STUDENT_JWT_SECRET` and `ADMIN_JWT_SECRET`.
  - [`shardStudentAuth.js`](../backend/src/middleware/shardStudentAuth.js) binds student tokens to `{ candidateId, registrationId, loginSessionId, shardId, examKey }`.
  - [`ShardAnswerSyncWorker`](../backend/src/workers/shardAnswerSyncWorker.js) rejects any SQS message whose `shard_id` does not match its local `SHARD_ID` (`CROSS_SHARD_MESSAGE_REJECTED`).
- **Strict Fee Gate & Input Validation**:
  - Only `SUCCESS` and `PAID` registration payment statuses pass `/api/gtst/login`; all other statuses fail `403 PAYMENT_NOT_COMPLETED`.
  - UUID validation (`isUuid`), `EVENT_ID_RE` format checks, parameterized PostgreSQL queries, rate limiting (`gtstLoginLimiter`, `answerLimiter`, `sessionLimiter`), and zero browser exposure of AWS keys or DB hosts.

## 2. Least-Privilege IAM Policies (No Root Credentials)
1. **Central Coordinator & Shard 1 EC2 Profile (Account `381183037687`)**: [`deploy/iam/central-dynamodb-sqs-cloudwatch-policy.json`](../deploy/iam/central-dynamodb-sqs-cloudwatch-policy.json) — scoped strictly to `GTST_Student_Allocation`, `GTST_Answer_Journal`, `gtst-shard{1..4}-sync.fifo`/`dlq.fifo`, `gtst/central/*` Secrets Manager, and `GTST/MultiShardExam` CloudWatch metrics via EC2 IMDSv2.
2. **Remote Shard `2..4` EC2 Profile**: [`deploy/iam/shard-backend-secrets-cloudwatch-policy.json`](../deploy/iam/shard-backend-secrets-cloudwatch-policy.json) — grants Secrets Manager read for that shard's secrets, CloudWatch telemetry, and `sts:AssumeRole` with `sts:ExternalId` into `381183037687` (`gtst-shard<N>-sqs-worker-role`).
3. **Cross-Account SQS Worker Trust & Scope Template**: [`deploy/iam/cross-account-sqs-consumer-role-policy.json`](../deploy/iam/cross-account-sqs-consumer-role-policy.json) — restricts each remote shard account to polling and deleting ONLY its own shard's FIFO queue.
