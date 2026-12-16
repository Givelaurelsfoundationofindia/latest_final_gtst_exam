# GTST+ Load Test Results (Stage 9 — Real AWS EC2 + RDS & Local Harness)

## 1. Real AWS Staging Load Benchmark (Phase E — `gtst_stage_load`)
Executed directly against the deployed staging stack in `ap-south-1` (`vpc-03747a006ffeb9340`) using [`backend/scripts/loadTestExamFlow.js`](../backend/scripts/loadTestExamFlow.js) (`--questions=3 --stagger-ms=5`):
- **Target Endpoint**: `https://13.235.49.247.sslip.io` (Nginx `1.28.3` TLS 1.3 -> PM2 Node.js v22 Express 5 -> AWS RDS VPC `172.31.30.206:5432`)
- **EC2 Compute**: `i-0166ad5ddfd2426d9` (`m7i-flex.large`, 2 vCPUs, 7,775 MiB RAM)
- **AWS RDS**: `database-1` (`db.t4g.micro`, PostgreSQL `18.3`, 2 vCPUs, 1 GiB RAM, `max_connections = 79`, `RDS_POOL_MAX = 20`)
- **Isolation Guarantee**: Executed in an isolated temporary RDS database (`gtst_stage_load`) so `gtst_plus_snapshot` (`3` exams, `111` sessions, `5,670` answers at benchmark start) remained 100% unmodified (`3 / 111 / 5,670` verified identically afterward), then `gtst_stage_load` was dropped.

| Concurrency Tier | Wall Time (ms) | Total HTTPS Requests | Committed Answers | Errors | Error Rate (%) | Overall Latency (p50 / p95 / p99 / max ms) | Question Load Latency (p50 / p95 / p99 ms) | Answer Save Latency (p50 / p95 / p99 ms) | RDS Conns (Active / Idle-Tx) | EC2 Used RAM / PM2 RSS | EC2 Load Avg (1m) |
| ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | --- | ---: | --- | ---: |
| **100** | 2,816 | 900 | 300 | 0 | **0.00%** | 216 / 826 / 948 / 1,051 | 385 / 945 / 1,046 | 215 / 249 / 272 | 21 (1 / 0) | 880 MB / 169.7 MB | 0.06 |
| **250** | 4,901 | 2,250 | 750 | 0 | **0.00%** | 405 / 713 / 859 / 920 | 502 / 858 / 911 | 404 / 538 / 744 | 21 (1 / 0) | 947 MB / 197.7 MB | 0.30 |
| **500** | 8,494 | 4,500 | 1,500 | 0 | **0.00%** | 731 / 1,076 / 1,255 / 1,391 | 907 / 1,249 / 1,276 | 741 / 951 / 1,193 | 21 (1 / 0) | 1,011 MB / 247.6 MB | 0.79 |
| **750** | 12,579 | 6,750 | 2,250 | 0 | **0.00%** | 742 / 2,095 / 3,409 / 8,230 | 926 / 2,258 / 7,649 | 746 / 2,109 / 3,391 | 21 (1 / 0) | 1,033 MB / 275.6 MB | 0.96 |
| **1,000** | 15,469 | 9,000 | 3,000 | 0 | **0.00%** | 759 / 2,956 / 5,812 / 9,307 | 1,603 / 3,273 / 4,125 | 730 / 2,782 / 5,828 | 21 (1 / 0) | 1,050 MB / 276.3 MB | 1.52 |

- **Post-Load SQL Consistency Audit ([`attempt_consistency_audit.sql`](../backend/sql/checks/attempt_consistency_audit.sql))**: Executed on `gtst_stage_load` right after Tier `1,000` (`3,000` committed answers across `1,000` simultaneous students) -> **`0` violations across all `15` checks**.
- **Capacity Assessment**:
  - `100` to `500` simultaneous exam takers: **`0.00%` error**, `p95 <= 1,076 ms`, `p99 <= 1,255 ms`.
  - `750` to `1,000` simultaneous exam takers: **`0.00%` error** (`9,000 / 9,000` requests succeeded in `15.47 s`, `~582 req/s`), `RDS_POOL_MAX = 20` kept DB connections steady at `21 / 79` (`waitingCount = 0`), EC2 RAM stayed at `1,050 / 7,775 MiB`, and `db.t4g.micro` (`1 GiB RAM`) tail latency rose to `p95 = 2.96 s` / `p99 = 5.81 s` (`max = 9.31 s`). Upgrading `database-1` to **`db.t4g.medium` (4 GiB RAM)** during the live exam window is recommended for lower p99 latency headroom.

## 2. Phase D Local In-Process Harness Results (`PGlite` Baseline)
Prior to EC2 provisioning, an in-process Windows harness (`Express + rdsExamRepository + PGlite WASM`) ran `100`–`1,000` users (`task-1942`):
- `100` (`400` reqs, `0%` errors, `100` answers committed), `250` (`1,000` reqs, `0%` errors, `250` answers), `500` (`2,000` reqs, `0%` errors, `500` answers), `750` (`2,910` reqs, `1.55%` `cq:ECONNREFUSED`), `1,000` (`3,744` reqs, `3.42%` `cq:ECONNREFUSED` from loopback socket contention when WASM blocked the single thread `4.6s–5.5s`); **`0` violations** across all `15` checks in `attempt_consistency_audit.sql`.
- That run caught the `keepAliveTimeout` (`5000 ms`) race, leading to `server.keepAliveTimeout = 65000` / `server.headersTimeout = 66000` hardening in [`backend/src/server.js`](../backend/src/server.js).

## 3. Phase B Proctoring Risk-Scoring & Socket.IO Verification Harness
Verified locally in [`backend/test/proctoringControls.test.js`](../backend/test/proctoringControls.test.js) and [`backend/test/realMigrations.test.js`](../backend/test/realMigrations.test.js):
- **Concurrent Risk-Scoring Burst**: `100` seeded `COPY_ATTEMPT` events across `25` parallel `evaluateSessionRisk` invocations resolved deterministically (`riskScore = 500`, `riskLevel = "CRITICAL"`) in under `3s` with zero errors.
- **Socket.IO `/proctoring` Handshake & Broadcast**: Verified invalid-JWT rejection, admin room scoping, non-admin `admin:watch_exam` denial, concurrent duplicate-tab conflict detection (`exam:session_conflict` / `proctoring:multiple_session`), and live `exam:warn` delivery.
- **Real PostgreSQL Schema Audit (`PGlite`)**: Executed migrations `001`–`026` plus `attempt_consistency_audit.sql` with **`0` consistency anomalies** across all checks.

