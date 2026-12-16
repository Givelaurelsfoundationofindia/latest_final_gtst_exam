# GTST Environment Configuration Reference

> Never commit real `.env` files, RDS passwords, JWT secrets, or AWS keys to Git. Store production values in AWS Secrets Manager and populate host `.env` files with `chmod 600`.

## 1. Template Files Added
| Component | Host Account / Target | Template File |
|---|---|---|
| Central Coordinator (`PORT=5000`) | Account 1 (`381183037687`, `3101-ec2-2`) | [`deploy/env/central-api.env.example`](../deploy/env/central-api.env.example) |
| `SHARD_1` Backend & Worker (`PORT=5001`) | Account 1 (`381183037687`, `3101-ec2-2` -> `gtst-account2-db`) | [`deploy/env/account1-backend.env.example`](../deploy/env/account1-backend.env.example) |
| `SHARD_2` Backend & Worker (`PORT=5000`) | Account 2 (`188820299413`, `Ranjith-ec2-4` -> `gtstexam-4`) | [`deploy/env/account2-backend.env.example`](../deploy/env/account2-backend.env.example) |
| `SHARD_3` Backend & Worker | Account 3 (Placeholder) | [`deploy/env/account3-backend.env.example`](../deploy/env/account3-backend.env.example) |
| `SHARD_4` Backend & Worker | Account 4 (Placeholder) | [`deploy/env/account4-backend.env.example`](../deploy/env/account4-backend.env.example) |
| Unified React + Vite Portal | Central Origin (`VITE_MULTI_SHARD_ENABLED=true`) | [`deploy/env/frontend.env.example`](../deploy/env/frontend.env.example) |

## 2. Critical Environment Variables

### Central Coordinator (`381183037687`)
- `PROCESS_ROLE=coordinator`, `PORT=5000`, `AWS_REGION=ap-southeast-2`
- `REQUIRE_GTST_PAYMENT_VERIFIED=true` — Strictly restricts exam login to `SUCCESS` or `PAID` registrations (`PAYMENT_NOT_COMPLETED` for all others).
- `ALLOCATION_REGISTRY_DRIVER=dynamodb`, `DYNAMODB_ALLOCATION_TABLE=GTST_Student_Allocation`
- `ANSWER_JOURNAL_DRIVER=dynamodb`, `DYNAMODB_JOURNAL_TABLE=GTST_Answer_Journal`, `ANSWER_JOURNAL_USE_TRANSACTIONS=true`
- `SHARD_1_SQS_URL` .. `SHARD_4_SQS_URL` & `SHARD_1_DLQ_URL` .. `SHARD_4_DLQ_URL`
- `ALLOCATION_TARGET_PER_SHARD=25`, `HEALTH_MAX_CPU_PCT=85`, `HEALTH_MAX_MEM_PCT=90`, `HEALTH_MAX_DB_LATENCY_MS=1000`
- `GTST_INTERNAL_SHARD_SECRET` & `SHARD_SERVICE_TOKEN_TTL_SECONDS=60`

### Shard Backends & Workers (`SHARD_1`..`SHARD_4`)
- `PROCESS_ROLE=shard`, `SHARD_ID=SHARD_<1..4>`
- `REQUIRE_INTERNAL_GATEWAY_AUTH=true` — Enforces signed HMAC + `X-GTST-Request-Id` replay guard + `X-GTST-Gateway-Timestamp` verification on `/api/exam/*`.
- `EXAM_DB_DRIVER=rds`, `RDS_POOL_MAX=10`, `SQS_WORKER_POOL_MAX=4`, `RDS_SSL_REJECT_UNAUTHORIZED=true`, `RDS_SSL_CA_PATH=/srv/gtst/app/backend/certs/global-bundle.pem`
- On Accounts 2–4: `SHARD_SQS_ASSUME_ROLE_ARN=arn:aws:iam::381183037687:role/gtst-shard<N>-sqs-worker-role`, `SHARD_SQS_EXTERNAL_ID=<SHARED_EXTERNAL_ID>`, `SHARD_SQS_URL=https://sqs.ap-southeast-2.amazonaws.com/381183037687/gtst-shard<N>-sync.fifo`

### Student React + Vite Portal
- `VITE_MULTI_SHARD_ENABLED=true`, `VITE_SAME_ORIGIN_API=true` (or `VITE_CENTRAL_API_URL=https://<CENTRAL_PORTAL_DOMAIN>`) — Zero backend shard URLs, AWS keys, or RDS hostnames are embedded in browser code.
