# GTST Multi-Shard Deployment Guide (`ap-southeast-2`)

> **Operator Gate**: Do not apply these commands to production until all four Shard HTTPS domains, Account 3/4 details, and operator cutover approval are confirmed.

## 1. Provision Account 1 DynamoDB, SQS/DLQ & Lambda Router (`381183037687`)
1. Deploy [`deploy/aws/cloudformation-multishard-core.yaml`](../deploy/aws/cloudformation-multishard-core.yaml) in AWS Account `381183037687` (`ap-southeast-2`), supplying `Account2Id=188820299413`, confirmed `Account3Id`, `Account4Id`, and secret `ShardExternalId`.
2. Package and upload [`infra/lambda/answerJournalStreamRouter.js`](../infra/lambda/answerJournalStreamRouter.js) (+ `@aws-sdk/client-sqs` / `infra/lambda/package.json`) to `GTSTAnswerJournalStreamRouter`.
3. Attach [`deploy/iam/central-dynamodb-sqs-cloudwatch-policy.json`](../deploy/iam/central-dynamodb-sqs-cloudwatch-policy.json) to the EC2 Instance Profile of `3101-ec2-2` (`i-02e0571586d01db62`).
4. Attach [`deploy/iam/shard-backend-secrets-cloudwatch-policy.json`](../deploy/iam/shard-backend-secrets-cloudwatch-policy.json) to the Instance Profiles of Shards `2`, `3`, and `4`.

## 2. Database Migration Checklist (Apply on Each Independent Shard RDS `1..4`)
Ensure RDS migrations `001`–`030` are already applied cleanly, then execute as RDS master user on each independent `postgres` database (`gtst-account2-db`, `gtstexam-4`, Account 3 DB, Account 4 DB):
1. Run [`backend/sql/031_multishard_allocation_and_answer_versioning.sql`](../backend/sql/031_multishard_allocation_and_answer_versioning.sql).
2. Confirm `rds_app_role.sql` grants execution on `save_versioned_exam_answer` cleanly.
3. Verify schema integrity:
   - `exam_sessions.shard_id`, `exam_answers.answer_version`, `exam_answers.event_id`, unique constraint `(session_id, event_id)`.

## 3. Deploy Shard Backends (Accounts 2, 3, 4)
1. Install Node.js 22 LTS, PM2, Nginx, and AWS RDS CA bundle (`/srv/gtst/app/backend/certs/global-bundle.pem`).
2. Populate `/srv/gtst/app/backend/.env` (`chmod 600`) from `deploy/env/account<N>-backend.env.example`.
3. Run `npm ci --omit=dev` inside `/srv/gtst/app/backend`.
4. Start backend + shard-specific SQS worker via PM2:
   ```bash
   pm2 start /srv/gtst/app/deploy/pm2/ecosystem.shard-worker.config.cjs --update-env
   pm2 save
   ```
5. Verify HTTPS TLS termination on port `443` and run:
   ```bash
   curl -fsS https://<SHARD_N_HTTPS_DOMAIN>/health
   curl -fsS https://<SHARD_N_HTTPS_DOMAIN>/health/ready
   ```

## 4. Deploy Account 1 Co-Resident Coordinator & `SHARD_1` (`3101-ec2-2`, `381183037687`)
1. Place `/srv/gtst/config/coordinator.env` (`deploy/env/central-api.env.example`) and `/srv/gtst/config/shard1.env` (`deploy/env/account1-backend.env.example`) with `chmod 600`.
2. Start all three isolated PM2 processes without creating a 5th EC2:
   ```bash
   pm2 start /srv/gtst/app/deploy/pm2/ecosystem.coordinator-shard1.config.cjs --update-env
   pm2 save
   ```
3. Build unified React + Vite portal cleanly using `deploy/env/frontend.env.example` (`VITE_MULTI_SHARD_ENABLED=true`) and copy `dist/` to `/srv/gtst/student`.
4. Configure Nginx TLS on Account 1 (`443`) to serve `/srv/gtst/student`, proxy `/api/` and `/socket.io/` to `127.0.0.1:5000` (`gtst-coordinator`), and verify:
   ```bash
   curl -fsS http://127.0.0.1:5001/health/ready   # SHARD_1 process
   curl -fsS https://<CENTRAL_PORTAL_DOMAIN>/health/ready
   ```
5. Authenticate with Admin JWT and verify `GET /api/gtst/backends/status` reports `SHARD_1..SHARD_4` healthy before opening exam traffic.
