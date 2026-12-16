# GTST Multi-Shard Verification & Load Test Report

> **Important**: Live `k6` load testing against the 4 AWS `ap-southeast-2` accounts was **not** executed because live AWS endpoints, Account 3/4 credentials, and production cutover approval have not been supplied, and the `k6` CLI binary is not installed in this Windows workspace. No production throughput is claimed without running `k6` against the target hardware (`m7i-flex.large` + `db.t4g.micro`).

## 1. Automated Verification Summary (Observed Locally After Code Complete)
- **Frontend Unit Tests (`npm test`)**: **48/48 passed** (`0` failed, `0` skipped) including [`test/centralGtstClient.test.js`](../test/centralGtstClient.test.js) (Bearer JWT, `X-Idempotency-Key`, monotonic `answerVersion`, `502` retries, `clientRequestId`, `eventType`, and `/api/gtst/heartbeat`).
- **Frontend Production Build (`npm run build`)**: **Passed** (`vite build` produced `dist/index.html` and hashed chunks cleanly).
- **Targeted Backend Validation Suites**: **61/61 passed** (`0` failed, `0` skipped) across:
  - [`backend/test/multiShardMasterValidation.test.js`](../backend/test/multiShardMasterValidation.test.js) (4/4): Confirmed `381183037687` / `188820299413` inventory & `SHARD_3..4` placeholders; strict `SUCCESS`/`PAID` fee gate returning `PAYMENT_NOT_COMPLETED` & Registration outage fail-closed check; DynamoDB `TransactWriteItems` -> Stream Lambda `routeStreamRecords` -> `ShardAnswerSyncWorker` cross-shard isolation; HMAC replay protection & production HTTPS enforcement.
  - [`backend/test/multiShardIntegration.test.js`](../backend/test/multiShardIntegration.test.js) (5/5): 15-scenario end-to-end verification using real PGlite WASM PostgreSQL (`001`–`031`) + SigV4 DynamoDB/SQS RPC mock HTTP server.
  - [`backend/test/realMigrations.test.js`](../backend/test/realMigrations.test.js), [`backend/test/rdsExamRepository.test.js`](../backend/test/rdsExamRepository.test.js), [`backend/test/security.test.js`](../backend/test/security.test.js), [`backend/test/liveInvigilation.test.js`](../backend/test/liveInvigilation.test.js), [`backend/test/proctoringControls.test.js`](../backend/test/proctoringControls.test.js).

*(Full `cd backend; npm test` will also be re-run cleanly after documentation creation; see final response for post-edit totals.)*

## 2. Progressive Load Test Plan Ready to Run (`test/load/gtst-multishard-k6.js`)
Once live coordinator + all 4 shards are deployed in staging/pre-production, execute progressive `k6` stages from [`test/load/gtst-multishard-k6.js`](../test/load/gtst-multishard-k6.js):

```bash
# Default staged run: 25 -> 50 -> 100 -> 150 concurrent virtual students
k6 run -e BASE_URL=https://<CENTRAL_PORTAL_DOMAIN> -e EXAM_CODE=GTST-2026 test/load/gtst-multishard-k6.js

# Individual concurrency tier verification
k6 run -e TARGET_VUS=100 -e DURATION=3m -e BASE_URL=https://<CENTRAL_PORTAL_DOMAIN> test/load/gtst-multishard-k6.js
```

### Pass Thresholds Configured in Script
- `http_req_failed`: `< 2%`
- `http_req_duration`: `p(95) < 1500ms`
- `gtst_answer_save_errors`: `< 1%`
- Observe `GET /metrics/capacity` across `SHARD_1..4` and CloudWatch RDS CPU/connection counts on every `db.t4g.micro` during 25, 50, 100, and 150 VU runs to validate safe connection pool bounds (`RDS_POOL_MAX=10`, `SQS_WORKER_POOL_MAX=4`).
