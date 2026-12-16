# GTST Four-Account Multi-Shard Implementation Changelog

## Phase 2 — Infrastructure, IAM, Process Separation & Env Templates
- Created AWS CloudFormation core stack: [`deploy/aws/cloudformation-multishard-core.yaml`](../deploy/aws/cloudformation-multishard-core.yaml) (`GTST_Student_Allocation`, `GTST_Answer_Journal` with Streams, 4× per-shard SQS FIFO queues + 4× DLQs, Lambda stream router, cross-account worker IAM role, and CloudWatch DLQ alarms).
- Updated least-privilege IAM policies: [`deploy/iam/central-dynamodb-sqs-cloudwatch-policy.json`](../deploy/iam/central-dynamodb-sqs-cloudwatch-policy.json), [`deploy/iam/shard-backend-secrets-cloudwatch-policy.json`](../deploy/iam/shard-backend-secrets-cloudwatch-policy.json), and [`deploy/iam/cross-account-sqs-consumer-role-policy.json`](../deploy/iam/cross-account-sqs-consumer-role-policy.json).
- Added Account 1 co-residency & shard worker PM2 manifests: [`deploy/pm2/ecosystem.coordinator-shard1.config.cjs`](../deploy/pm2/ecosystem.coordinator-shard1.config.cjs), [`deploy/pm2/ecosystem.shard-worker.config.cjs`](../deploy/pm2/ecosystem.shard-worker.config.cjs).
- Updated environment templates (`deploy/env/*.env.example`) for Account 1 (`381183037687` Coordinator + `SHARD_1`), Account 2 (`188820299413` `SHARD_2`), `SHARD_3`/`SHARD_4` placeholders, and unified frontend.

## Phase 3 & 4 — Coordinator, DynamoDB Transactions, Strict Fee Gate, Streams & Workers
- Updated [`backend/src/sharding/shardConfig.js`](../backend/src/sharding/shardConfig.js) with confirmed `SHARD_1`/`SHARD_2` inventory, `SHARD_3`/`SHARD_4` placeholders, and `normalizeShardKey()`.
- Upgraded [`backend/src/sharding/studentAllocationRegistry.js`](../backend/src/sharding/studentAllocationRegistry.js) with full schema attributes (`last_backend`, `recovery_status`, `updated_at`, conditional locks).
- Upgraded [`backend/src/sharding/answerJournalService.js`](../backend/src/sharding/answerJournalService.js) to execute atomic DynamoDB `TransactWriteItems` (immutable `EVENT#` + monotonic `LATEST#`), per-shard SQS FIFO/DLQ enqueueing, and `getQueueTelemetry()`.
- Updated [`backend/src/sharding/shardOrchestrator.js`](../backend/src/sharding/shardOrchestrator.js) with target-per-shard weighting (`ALLOCATION_TARGET_PER_SHARD=25`), queue lag telemetry, production HTTPS enforcement, and replay-protected HMAC headers (`X-GTST-Request-Id`, `X-GTST-Gateway-Timestamp`, `X-GTST-Gateway-Signature`).
- Added [`backend/src/middleware/internalGatewayAuth.js`](../backend/src/middleware/internalGatewayAuth.js) and wired optional strict gateway verification into [`backend/src/server.js`](../backend/src/server.js).
- Updated [`backend/src/controllers/gtst.controller.js`](../backend/src/controllers/gtst.controller.js) & [`backend/src/routes/gtst.routes.js`](../backend/src/routes/gtst.routes.js) to enforce strict `SUCCESS`/`PAID`-only fee verification (`PAYMENT_NOT_COMPLETED`), fail closed (`503`) on Registration outage while preserving active sessions, track pause intervals, and add `POST /api/gtst/heartbeat`.
- Updated [`backend/src/monitoring/healthMetrics.js`](../backend/src/monitoring/healthMetrics.js) with `activeStudentSessions`, `queueBacklog`, and `journalSyncDelayMs`.
- Added AWS Lambda Stream Router [`infra/lambda/answerJournalStreamRouter.js`](../infra/lambda/answerJournalStreamRouter.js) (+ [`infra/lambda/package.json`](../infra/lambda/package.json)) and per-shard SQS consumer [`backend/src/workers/shardAnswerSyncWorker.js`](../backend/src/workers/shardAnswerSyncWorker.js) + STS `AssumeRole` support in [`backend/src/sharding/awsSigV4Client.js`](../backend/src/sharding/awsSigV4Client.js).

## Phase 5 — Unified React + Vite Portal
- Updated [`src/services/examService.js`](../src/services/examService.js) & [`src/context/AuthContext.jsx`](../src/context/AuthContext.jsx) for multi-shard heartbeat routing (`/api/gtst/heartbeat`), `clientRequestId`/`eventType` answer metadata, and clear `PAYMENT_NOT_COMPLETED` messaging while preserving all UI screens and 60-MCQ sequential rules.

## Phase 6 & 7 — Validation Tests & Documentation Deliverables
- Updated [`backend/test/multiShardIntegration.test.js`](../backend/test/multiShardIntegration.test.js), [`test/centralGtstClient.test.js`](../test/centralGtstClient.test.js), and added [`backend/test/multiShardMasterValidation.test.js`](../backend/test/multiShardMasterValidation.test.js).
- Authored all 9 deliverables under `docs/GTST_*.md`.
