# GTST+ Recording RLS — Option A Security Implementation Report

**Branch:** `release/live-invigilation-prod-ready`  
**Implementation Status:** Complete (Code, SQL Migration `033`, Rollback, PG17 Security Verification)  
**Production Readiness Status:** **`BLOCKED`**

> [!IMPORTANT]
> Production deployment, production RDS migrations, AWS IAM/credential modifications, and `RECORDING_ENABLED=true` remain **strictly prohibited and unexecuted**. Existing migration [`backend/sql/032_exam_recordings.sql`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/sql/032_exam_recordings.sql) was left untouched.

---

## 1. Final Architecture (Option A)

Option A separates the shared student/exam database workload from backend recording orchestration at **both** the PostgreSQL role layer and the Node.js connection-pool layer, enforced by non-permissive PostgreSQL Row-Level Security (RLS) across all five recording tables:

```text
  Student Request (studentAuth)
        │  pool: gtst_app_user (read-only student-owned SELECT; 0 write grants)
        ▼
  RDS / Exam Pool (getRdsPool / examSupabase)

  Admin Request (adminJwtAuth + withAdminActor) ─┐
  Recording Worker (RecordingWorker / Queue)    ─┼──► AsyncLocalStorage (dbActorContext)
  Startup Recovery (runStartupRecovery)         ─┘       gtst.actor_role / actor_id / candidate_id
        │                                                 set_config(..., true) [tx-scoped local]
        │  pool: getRecordingRdsPool() (dedicated role: gtst_recording_service)
        ▼
  PostgreSQL 17+ RDS with NOBYPASSRLS + 32 RLS Policies on 5 Recording Tables
```

### Key Architectural Safeguards

1. **Dedicated Role & Separate Connection Pool ([`rds.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/config/rds.js), [`recordingDb.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/config/recordingDb.js)):**
   - `buildRecordingPoolConfig()` requires dedicated recording DB credentials (`RECORDING_DB_NOT_CONFIGURED` if absent in production RDS mode) and explicitly refuses to reuse `gtst_app_user` or shared `RDS_USER` in production (`RECORDING_DB_ROLE_SEPARATION_ERROR`).
   - TLS is enforced for RDS connections, pool size defaults cleanly via `RDS_RECORDING_POOL_MAX=15`, and `closeRecordingRdsPool()` tears down the pool cleanly during [`server.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/server.js) shutdown.
   - Startup in [`server.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/server.js) fails fast when `IS_PRODUCTION && RECORDING_ENABLED === "true"` encounters `RECORDING_DB_*` or `S3_STAGING_*` configuration errors.
   - Non-production, non-RDS unit/browser harnesses fall back to `examSupabase` transparently without breaking existing exam tests.

2. **Transaction-Scoped Actor Context ([`dbActorContext.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/database/dbActorContext.js), [`rdsExamRepository.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/database/rdsExamRepository.js)):**
   - `AsyncLocalStorage` binds normalized actor tuples `{ role, actorId, candidateId }` (`role` strictly validated in `['STUDENT', 'ADMIN', 'WORKER', 'RECOVERY']` with strict UUID validation).
   - `applyDbActorLocals()` uses parameterized `set_config('gtst.actor_role', ..., true)`, `set_config('gtst.actor_id', ..., true)`, and `set_config('gtst.candidate_id', ..., true)` with `is_local = true` inside explicit transactions.
   - Outside explicit `withTransaction()` calls, `RdsQueryBuilder` automatically wraps actor-bound queries in `BEGIN -> applyDbActorLocals -> query/count -> COMMIT/ROLLBACK -> clearDbActorLocals -> conn.release()` and sequentializes `count: 'exact'` operations on the same checked-out connection.
   - `clearDbActorLocals()` explicitly resets `gtst.*` GUCs (`set_config(..., '', false)`) in `finally` blocks prior to releasing pooled connections back to `pg-pool`, eliminating pooled session identity carryover even across aborted/rolled-back transactions.

3. **Runtime Worker Cohesion ([`recording.service.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.service.js), [`recording.worker.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.worker.js), [`recording.queue.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.queue.js)):**
   - Recording capture (`worker`) and durable archive uploading (`queue`) share a cohesive `runtimeWorkerId` UUID by default when started by `recording.service.js`.
   - All nine admin endpoints in [`recording.controller.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.controller.js) run through `withAdminActor`, validating UUID `req.admin.id` (HTTP `401` on invalid identity) and scoping DB operations to `ADMIN`.
   - Student-facing lookup helper `getStudentOwnRecordingSummary(candidateId, studentPoolDb)` in [`recording.repository.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.repository.js) uses the `gtst_app_user` exam pool under `STUDENT` actor context.

---

## 2. Actor Access-Control Matrix

| Actor | DB Role | Actor Context (`gtst.actor_*`) | `exam_recording_sessions` | `exam_recording_tracks` | `exam_recording_segments` | `recording_upload_jobs` | `recording_audit_logs` | Core Exam Tables (`exam_answers`, `questions`, `admin_users`, etc.) |
|---|---|---|---|---|---|---|---|---|
| **Student** | `gtst_app_user` | `STUDENT` + `candidate_id` | `SELECT` own rows only (`candidate_id` match) | `SELECT` own tracks only (parent session match) | `SELECT` own segments only (parent session match) | Denied (`REVOKE ALL` + no student RLS policy) | Denied (`REVOKE ALL` + no student RLS policy) | Existing student exam flow unchanged (`getRdsPool()`) |
| **Admin** | `gtst_recording_service` | `ADMIN` + verified `admin_users.id` | `SELECT` / `INSERT` / `UPDATE` (live active `admin_users` verified in RLS) | `SELECT` / `INSERT` / `UPDATE` (live active `admin_users` verified in RLS) | `SELECT` / `INSERT` / `UPDATE` (live active `admin_users` verified in RLS) | `SELECT` / `INSERT` / `UPDATE` (e.g. `retryJobManually`) | `SELECT`, append-only `INSERT` (no `UPDATE`/`DELETE`) | Denied (`SELECT` only on `exams`, `exam_candidates`, `exam_sessions`, `live_proctoring_sessions`) |
| **Recording Worker** | `gtst_recording_service` | `WORKER` + `actor_id` (`worker_id`) | `SELECT` / `INSERT` / `UPDATE` owned active sessions (`worker_id = actor_id` or held upload job) | `SELECT` / `INSERT` / `UPDATE` tracks belonging to worker-owned sessions | `SELECT` / `INSERT` / `UPDATE` segments owned by active session or held upload job (`UPLOADING`/`VERIFYING`) | `SELECT` / `INSERT` / `UPDATE` active, claimed, or due jobs owned by worker | Append-only `INSERT` for worker's `actor_id` (no `UPDATE`/`DELETE`; cannot read other actors' audit trails) | Denied (no access to `exam_answers`, `questions`, `admin_users`, etc.) |
| **Background Recovery** | `gtst_recording_service` | `RECOVERY` + `actor_id` | `SELECT` / `UPDATE` stale/orphaned sessions eligible for recovery | `SELECT` / `UPDATE` interrupted tracks of recovered sessions | `SELECT` / `UPDATE` stale recovery-eligible segments | `SELECT` / `UPDATE` expired/stale locked jobs (`RETRY_WAIT` transition) | Append-only `INSERT` for recovery events | Denied |

> [!NOTE]
> Ownership checks (`candidate_id`, `exam_id`, `session_id`) on child inserts/updates validate parent hierarchy relationships so neither workers nor compromised calls can attach segments/tracks across mismatched students or exams.

---

## 3. Database Role Permissions & RLS Policy Architecture

Implemented in [`backend/sql/033_exam_recording_rls_option_a.sql`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/sql/033_exam_recording_rls_option_a.sql):

### Role Privileges (`NOBYPASSRLS`)

Both roles are created idempotently as non-privileged `NOLOGIN` group/service roles (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`) for login role membership (`GRANT gtst_recording_service TO <rds_recording_login>`):

- **`gtst_app_user`:**
  - `SELECT` only on `exam_recording_sessions`, `exam_recording_tracks`, `exam_recording_segments`.
  - `REVOKE ALL` on `recording_upload_jobs` and `recording_audit_logs`.
  - `0` write grants (`INSERT`, `UPDATE`, `DELETE`) on any recording table.
- **`gtst_recording_service`:**
  - `SELECT, INSERT, UPDATE` on `exam_recording_sessions`, `exam_recording_tracks`, `exam_recording_segments`, `recording_upload_jobs`.
  - `SELECT, INSERT` on `recording_audit_logs` (append-only audit invariant; no `UPDATE`, no `DELETE`).
  - `SELECT` only on foreign-key lookup/validation tables: `exams`, `exam_candidates`, `exam_sessions`, `live_proctoring_sessions`.
  - Zero access to sensitive/unrelated tables (`exam_answers`, `questions`, `admin_users`, `student_login_sessions`, etc.).

### Helper Functions, Indexes & 32 Non-Permissive Policies

- **Zero Permissive Bypasses:** No `USING (true)` or `WITH CHECK (true)` policies exist anywhere in `033`.
- **Helper Functions:**
  - `gtst_setting_text`, `gtst_setting_uuid` (safe null-if-empty transaction GUC readers)
  - `gtst_is_verified_admin` (`SECURITY DEFINER`, verifies active `admin_users` row inside PostgreSQL without exposing `admin_users` table `SELECT` to `gtst_recording_service`)
  - `gtst_recording_session_matches`, `gtst_track_belongs_to_recording`, `gtst_segment_matches`
  - `gtst_worker_owns_recording_session`, `gtst_worker_holds_recording_job`, `gtst_worker_holds_segment_job`
- **4 Composite RLS Indexes:**
  - `idx_exam_rec_sessions_ownership`
  - `idx_exam_rec_tracks_ownership`
  - `idx_rec_upload_jobs_worker_lock`
  - `idx_rec_upload_jobs_segment_worker`
- **32 RLS Policies across 5 Tables:** Explicitly split per actor and SQL command (`SELECT`, `INSERT`, `UPDATE`, `DELETE` denied by omission/non-grant) covering `exam_recording_sessions`, `exam_recording_tracks`, `exam_recording_segments`, `recording_upload_jobs`, and `recording_audit_logs`.
- **PostgreSQL 17 Update-Visibility Handling:** Because PostgreSQL 17 applies `FOR SELECT` RLS policies to updated rows returned by `UPDATE ... RETURNING`, [`recording.repository.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.repository.js) and [`recording.queue.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.queue.js) persist `exam_recording_segments` and session counters **before** transitioning `recording_upload_jobs`, and terminal states (`ARCHIVED`, `FAILED`, `REQUIRES_REVIEW`) preserve `locked_by_worker: this.workerId, locked_until: null` (setting `locked_by_worker: null` on `RETRY_WAIT`) while `gtst_worker_holds_*_job` strictly bounds ongoing worker access to `status IN ('UPLOADING', 'VERIFYING')` and `rec_jobs_worker_update` `USING` restricts mutations to active/due job states. Once a job becomes terminal, the worker immediately loses access to mutate the job or inspect the finished segment/session.

---

## 4. Migration & Rollback Details

- **Forward Migration:** [`backend/sql/033_exam_recording_rls_option_a.sql`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/sql/033_exam_recording_rls_option_a.sql)
- **Rollback Migration:** [`backend/sql/rollback/033_exam_recording_rls_option_a_rollback.sql`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/sql/rollback/033_exam_recording_rls_option_a_rollback.sql) — cleanly drops all 32 policies, revokes `gtst_recording_service` privileges, restores `032` grants/default-deny state, and drops `033` helper functions and indexes without dropping tables or data.
- **Disposable PG17 Verification (`127.0.0.1:15432`, exit `0`):**
  1. Applied all `33` sequential SQL migrations (`001`–`033`) -> confirmed `32` Option A RLS policies active.
  2. Applied `033_exam_recording_rls_option_a_rollback.sql` -> confirmed `0` Option A policies remaining.
  3. Applied `032` rollback -> confirmed `0` recording tables remaining.
  4. Re-applied `032` and `033`, then re-applied `033` idempotently -> confirmed `32` policies cleanly restored with exit code `0`.

---

## 5. Changed & Added Files (Option A Scope)

| File Path | Change Type | Purpose |
|---|---|---|
| [`backend/sql/033_exam_recording_rls_option_a.sql`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/sql/033_exam_recording_rls_option_a.sql) | Added | Roles, least-privilege grants, 4 indexes, helper functions, 32 RLS policies |
| [`backend/sql/rollback/033_exam_recording_rls_option_a_rollback.sql`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/sql/rollback/033_exam_recording_rls_option_a_rollback.sql) | Added | Reversible non-destructive rollback of `033` |
| [`backend/src/database/dbActorContext.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/database/dbActorContext.js) | Added | `AsyncLocalStorage` actor store + parameterized `set_config`/`clearDbActorLocals` |
| [`backend/src/config/recordingDb.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/config/recordingDb.js) | Added | Fail-closed routing of recording DB queries to `getRecordingRdsPool()` |
| [`backend/src/config/rds.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/config/rds.js) | Modified | Added `hasRecordingRdsConfig`, `buildRecordingPoolConfig`, `getRecordingRdsPool`, `checkRecordingRdsHealth`, `closeRecordingRdsPool` |
| [`backend/src/database/rdsExamRepository.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/database/rdsExamRepository.js) | Modified | Explicit transaction wrapping, tx-scoped `applyDbActorLocals`, pool clear-on-release |
| [`backend/src/modules/recording/recording.controller.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.controller.js) | Modified | Wrapped all 9 admin recording handlers in `withAdminActor` |
| [`backend/src/modules/recording/recording.repository.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.repository.js) | Modified | `getRecordingDb()` default, `getStudentOwnRecordingSummary`, PG17 update ordering, epoch timestamp safety |
| [`backend/src/modules/recording/recording.queue.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.queue.js) | Modified | `RECOVERY`/`WORKER`/`ADMIN` actor scopes and terminal `locked_by_worker` retention |
| [`backend/src/modules/recording/recording.worker.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.worker.js) | Modified | `WORKER` actor scoping on session sync, gap/error, segment creation, and teardown |
| [`backend/src/modules/recording/recording.recovery.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.recovery.js) | Modified | `RECOVERY` actor scope and `new Date(rec.updated_at).getTime() < cutoffMs` check |
| [`backend/src/modules/recording/recording.service.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.service.js) | Modified | Shared cohesive `runtimeWorkerId` between `worker` and `queue` |
| [`backend/src/server.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/server.js) | Modified | Production recording/S3 fail-fast startup gate and `closeRecordingRdsPool()` shutdown |
| [`backend/test/recordingRls.test.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/test/recordingRls.test.js) | Modified | Real PG17 `NOBYPASSRLS` security suite (Tests 1–10 + concurrency + pool reuse) |
| [`docs/deployment/GTST_RECORDING_RLS_IMPLEMENTATION_REPORT.md`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/docs/deployment/GTST_RECORDING_RLS_IMPLEMENTATION_REPORT.md) | Added | Final Option A implementation & verification report |

---

## 6. Security Test Results ([`backend/test/recordingRls.test.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/test/recordingRls.test.js))

Executed against disposable **PostgreSQL 17** (`127.0.0.1:15432`) using dedicated non-superuser login roles (`rolbypassrls = false`): **2 passed, 0 failed, 0 skipped (exit code `0`)**.

| Security Check | Verified Outcome |
|---|---|
| 1. Student A cannot read Student B's recording data | **PASS** — Cross-student `SELECT` on sessions, tracks, and segments returns 0 rows. |
| 2. Student A cannot modify Student B's recording data | **PASS** — `gtst_app_user` write attempts (`INSERT`/`UPDATE`/`DELETE`) fail with permission denied / RLS violation. |
| 3. Student B cannot access Student A's recording data | **PASS** — Bidirectional student isolation confirmed across sessions, tracks, and segments. |
| 4. Authorized admin operations work | **PASS** — Active `admin_users` identity succeeds for metadata views, upload-job retry, and audit logging. |
| 5. Unauthorized admin operations fail | **PASS** — Unknown, deactivated, and spoofed admin IDs rejected by `gtst_is_verified_admin()`. |
| 6. Recording worker processes authorized upload jobs | **PASS** — Cohesive `workerId` captures segments, updates counters, executes jobs, and loses post-terminal write/read access after `ARCHIVED`. |
| 7. Worker cannot access unrelated student/exam data | **PASS** — Worker A cannot read/mutate Worker B's jobs, cannot inject mismatched cross-student FKs, and has 0 access to unrelated exam tables; `RECOVERY` is bounded to stale states only. |
| 8. Students cannot access internal upload jobs or audit logs | **PASS** — `gtst_app_user` denied on `recording_upload_jobs` and `recording_audit_logs`. |
| 9. Unauthorized INSERT / UPDATE / DELETE operations fail | **PASS** — Write denials enforced across all 5 tables; `recording_audit_logs` `UPDATE`/`DELETE` denied (`append-only`). |
| 10. Connection-pool reuse & transaction rollback non-leakage | **PASS** — Forced `max=1` pool reusing identical `pg_backend_pid()` across requests and rolled-back transactions leaks zero `gtst.*` actor context or cross-tenant rows; 20 concurrent interleaved student queries preserve strict isolation. |

---

## 7. Complete Phase 5 Regression & Hygiene Results

### 7.1 Passed Suites

| Suite / Command | Scope / Environment | Passed | Failed | Skipped | Exit Code |
|---|---|---|---|---|---|
| `backend/test/recordingRls.test.js` | Disposable PG17 (`127.0.0.1:15432`, `NOBYPASSRLS`) | 2 | 0 | 0 | `0` |
| Option A SQL migrations `001`–`033` + rollback `033`/`032` + re-apply | Disposable PG17 (`127.0.0.1:15432`) | Pass | 0 | 0 | `0` |
| `backend/test/postgres.concurrency.test.js` | Disposable PG17 (`127.0.0.1:15432`) | 13 | 0 | 0 | `0` |
| `backend`: `node --max-old-space-size=512 --test --test-concurrency=1 test/*.test.cjs` | Sequential `.test.cjs` suites | 9 | 0 | 0 | `0` |
| `backend`: `node --test test/recordingSystem.test.js` | Recording engine/S3/queue/worker suite | 5 | 0 | 0 | `0` |
| `backend` per-file sequential `*.test.js` (non-WASM + PG-gated files, no `TEST_DATABASE_URL`) | 15 test files (`attemptIntegrity` 17, `deployment` 6, `failover` 4, `invigilationLoadAndSync` 2, `liveInvigilation` 11, `loginCase` 9, `multiShardMasterValidation` 4, `phase1_regression` 9, `postgres.concurrency` 0/13 skip, `proctoringControls` 4, `recordingRls` 1/1 skip, `recordingSystem` 5, `resetStudentAttempt` 2, `security` 14, `sessions` 23) | 111 | 0 | 14 | `0` |
| `admin-frontend`: `npm run typecheck` | `tsc --noEmit -p tsconfig.json` | Pass | 0 | 0 | `0` |
| `admin-frontend`: `npm run lint` | `oxlint` across `59` files (`26 warnings`) | Pass | 0 | 0 | `0` |
| `admin-frontend`: `npm run build` | `vite build` with `RAYON_NUM_THREADS=1`, `UV_THREADPOOL_SIZE=1`, `NODE_OPTIONS=--max-old-space-size=384` (`2110` modules, `4.54s`) | Pass | 0 | 0 | `0` |
| Root Student Frontend: `npm test` | Student portal Vitest suite | 49 | 0 | 0 | `0` |
| Root Student Frontend: `npm run lint` | `oxlint` across `353` files (`9391 warnings`) | Pass | 0 | 0 | `0` |
| Root Student Frontend: `npm run build` | Vite production bundle (`981ms`) | Pass | 0 | 0 | `0` |

### 7.2 Failed / Environment-Blocked Suites (Honest Host Evidence)

Every failure observed in the final regression pass occurred on this Windows workstation under severe virtual commit / `C:` drive exhaustion (`FreeVirtual_MB` ~`513–616 MB`, `C_freeGB` ~`0.055–0.076 GB`, caused by low free disk on `C:` preventing pagefile growth while IDE Java/Gradle language-server daemons consume host commit):

| Suite / Command | Observed Result | Root Cause |
|---|---|---|
| `backend/test/migrations.test.js` (PGlite WASM) | **0/9 (`RangeError: WebAssembly.Memory(): could not allocate memory`)** | Windows host commit exhaustion (`FreeCommit_MB=513` at run time). |
| `backend/test/multiShardIntegration.test.js` (PGlite WASM) | **0/5 (`RangeError: WebAssembly.Memory(): could not allocate memory`)** | Windows host commit exhaustion. |
| `backend/test/rdsExamRepository.test.js` (PGlite WASM) | **0/5 (`RangeError: WebAssembly.Memory(): could not allocate memory`)** | Windows host commit exhaustion *(previously passed 4/4 on this branch after `033` creation before host commit exhaustion; requires fresh run with adequate host commit)*. |
| `backend/test/realMigrations.test.js` (PGlite WASM) | **0/22 (`RangeError: WebAssembly.Memory(): could not allocate memory`)** | Windows host commit exhaustion. |
| `admin-frontend`: `npm run build` (default unbounded thread settings) | **FAILED (`JS heap OOM` / Rolldown `memory allocation of 176190 bytes failed`, exit `-1073740791`)** | Unbounded Rayon/Node threads exceeded ~559 MB free commit *(resolved cleanly when constrained with `RAYON_NUM_THREADS=1`, `UV_THREADPOOL_SIZE=1`, `--max-old-space-size=384`: exit `0`)*. |
| `node test/cloudflare-sfu-browser-e2e.mjs` | **FAILED (exit code `1`)** at `[E2E 1]` Admin Live Invigilation view | Student 1 established real WebRTC ICE connection to Cloudflare SFU cleanly; then `adminTab` emitted `BROWSER_ERROR: Unable to verify admin session: TypeError: Failed to fetch` followed by 75s CDP `Runtime.evaluate` timeouts and empty DOM/HTML while `FreeVirtual_MB` was ~`559–616 MB`. An isolated Node check proved `GET /api/admin/auth/me` on `backend/src/server.js` returns HTTP `200` cleanly. |
| `node test/recording-live-browser-e2e.mjs` | **FAILED (exit code `-2147483645`)** at `[REC E2E 1]` | V8 `Fatal process out of memory: Zone` under host commit exhaustion. |

### 7.3 Hygiene & Secret Scan

- Static pattern scan across all Option A SQL and JS files (`033_exam_recording_rls_option_a.sql`, `033_exam_recording_rls_option_a_rollback.sql`, `dbActorContext.js`, `recordingDb.js`, `rds.js`, `rdsExamRepository.js`, `recording.controller.js`, `recording.repository.js`, `recording.queue.js`, `recording.worker.js`, `recording.recovery.js`, `recording.service.js`, `server.js`): **`NO_HARDCODED_SECRET_MATCHES`**.
- Temporary directory check: `TMP_LEFTOVERS_AFTER=0`; `scratch/` contains only `rec-soak-60m-metrics.jsonl` and `rec-soak-smoke-metrics.jsonl`.

---

## 8. Remaining Risks & Blockers (Production Status = `BLOCKED`)

Production rollout of recording remains **`BLOCKED`** until all of the following are completed outside this workstation:

1. **Unblocked Full Regression Run on Adequately Provisioned Host (>= 4 GB Free Commit/RAM, >= 3 GB Free Disk):**
   - Re-run PGlite suites (`migrations.test.js`, `multiShardIntegration.test.js`, `rdsExamRepository.test.js`, `realMigrations.test.js`) with exit `0`.
   - Re-run real-browser `test/cloudflare-sfu-browser-e2e.mjs` and `test/recording-live-browser-e2e.mjs` with exit `0`.
   - Re-run full `REC_SOAK_MINUTES=60.5` continuous soak test with worker restarts, admin refreshes, and archive outages/recovery.
2. **External Storage & KMS Prerequisites:**
   - Verified writable RFC 4918 WebDAV / archive destination with live upload + SHA-256 verification and confirmed quota limits.
   - Approved private AWS S3 staging bucket (`S3_RECORDING_STAGING_BUCKET`), AWS region, KMS encryption key, and least-privilege IAM role permissions verified in staging.
3. **Controlled RDS Provisioning (When Explicitly Authorized Later):**
   - Create distinct login user(s) mapped to `gtst_recording_service` (separate from `gtst_app_user`) in staging/production RDS.
   - Configure dedicated recording RDS environment variables (`RDS_RECORDING_USER`, etc.) matching the Option A role separation rules (`buildRecordingPoolConfig()`).
   - Execute `backend/sql/033_exam_recording_rls_option_a.sql` during an approved maintenance window and verify live RDS RLS behavior before ever considering enabling `RECORDING_ENABLED=true`.
