# GTST Multi-Shard Rollback Guide

## 1. Zero-Data-Loss Application Rollback (Fastest — < 2 Minutes)
All existing `/api/exam/*` routes, sequential attempt tables (`001`–`030`), and existing RDS records are untouched and backward-compatible.

1. **Revert Frontend Flag**: Set `VITE_MULTI_SHARD_ENABLED=false` in the portal build configuration, run `npm run build`, and publish `dist/` back to the portal static root so browsers route strictly to standard `/api/exam/*` endpoints.
2. **Stop Co-Resident / Shard Workers Safely (Drain First)**:
   - Before stopping [`ShardAnswerSyncWorker`](../backend/src/workers/shardAnswerSyncWorker.js), verify all 4 SQS queues (`gtst-shard1..4-sync.fifo`) show `ApproximateNumberOfMessagesVisible = 0` or run `POST /api/gtst/reconcile/<SHARD_ID>` (Admin JWT) for any shard with `PENDING` journal items so no acknowledged answer stays un-synced in DynamoDB.
3. **Disable Coordinator Gateway Enforcement (If Reverting to Single-Shard EC2)**:
   - Set `REQUIRE_INTERNAL_GATEWAY_AUTH=false` on the standalone EC2 backend and restart PM2 cleanly (`pm2 restart gtst-backend --update-env`).

## 2. Database Schema Rollback (`031`, Maintenance Window Only)
> **Warning**: Execute only during a maintenance window when **zero** active exam sessions rely on `answer_version` / `event_id` idempotency.

Run [`backend/sql/rollback/031_multishard_allocation_and_answer_versioning_rollback.sql`](../backend/sql/rollback/031_multishard_allocation_and_answer_versioning_rollback.sql) on each shard PostgreSQL instance where `031` was applied. Note that existing `exam_sessions`, `exam_answers`, `exam_candidates`, and `exam_attempt_questions` columns from migrations `001`–`030` remain preserved.

## 3. Infrastructure Teardown (Optional, Account 1 `381183037687`)
Only after draining SQS/DLQ and archiving backups/exports:
- Delete Event Source Mapping + Lambda `GTSTAnswerJournalStreamRouter`, SQS queues, and DynamoDB tables via CloudFormation stack deletion if retiring multi-shard completely (retain DynamoDB tables with PITR if audit retention is required).
