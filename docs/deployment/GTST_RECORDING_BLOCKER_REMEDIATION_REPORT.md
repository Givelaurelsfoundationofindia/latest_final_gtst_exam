# GTST+ Live Exam Recording — Production Blocker Remediation Report

**Status:** `BLOCKED` *(code-level blockers in Phases 1–4 remediated and regression-verified; production rollout remains blocked pending external WebDAV/AWS/RDS infrastructure prerequisites, PostgreSQL RLS actor-context architectural decision, and full 60.5-minute staging soak execution)*  
**Branch:** `release/live-invigilation-prod-ready`  
**Audit Date:** 2026-12-09 (IST)  
**Deployment / Config Flag State:** No production changes applied (`RECORDING_ENABLED` remains unset/disabled for production; no EC2 restarts or production RDS migrations run).

---

## 1. Exact Changed & Added Files

### Modified Files (Code, Config Hygiene & Tests)
- [`backend/src/modules/recording/recording.s3Staging.js`](../../backend/src/modules/recording/recording.s3Staging.js) — Enforced production fail-closed S3 staging validation (`NODE_ENV === "production"` rejects missing/invalid `S3_RECORDING_STAGING_BUCKET`, invalid `AWS_REGION`, invalid `RECORDING_KMS_KEY_ID`, and any `"local"` / `"local-staging"` fallback), removed hardcoded `"gtst-recording-staging"` bucket literal, restricted local filesystem adapter strictly to development/test environments (or explicit `{ mode: "local" }` outside production), and added `verifyPermissions()` (`HeadBucketCommand`).
- [`backend/src/modules/recording/recording.service.js`](../../backend/src/modules/recording/recording.service.js) — Enforced `s3Staging.assertValidConfiguration()` on runtime `start()` and live `await s3Staging.verifyPermissions()` when `NODE_ENV === "production"` and S3 staging is active.
- [`backend/src/server.js`](../../backend/src/server.js) — Updated production server startup (`IS_PRODUCTION && RECORDING_ENABLED === "true"`) to fail fast (`process.exit(1)`) on `S3_STAGING_*` configuration errors rather than warning and continuing.
- [`backend/src/database/rdsExamRepository.js`](../../backend/src/database/rdsExamRepository.js) — Added the 5 recording tables (`exam_recording_sessions`, `exam_recording_tracks`, `exam_recording_segments`, `recording_upload_jobs`, `recording_audit_logs`) to `TABLE_SCHEMA` with exact primary keys, JSONB columns (`codec_info`, `details`), and foreign key relations matching `032_exam_recordings.sql`, without weakening identifier validation.
- [`backend/test/recordingSystem.test.js`](../../backend/test/recordingSystem.test.js) — Added production fail-closed S3 tests verifying startup rejection without bucket, valid bucket/KMS encryption and verified cleanup, dev/test local adapter behavior, `HeadBucketCommand` permission check failure, and zero local disk writes when S3 `PutObjectCommand` fails.
- [`backend/test/rdsExamRepository.test.js`](../../backend/test/rdsExamRepository.test.js) — Added full PGlite integration verification covering CRUD and JSONB roundtrips across all 5 recording tables, `RecordingRepository.getRecordingDetail()` compatibility, and strict rejection of unknown / SQL-injected table names.
- [`.gitignore`](../../.gitignore) — Added `.gtst-recording-staging/`, `scratch/`, `.tmp-rec-work/`, `.tmp-*`, `*.webm`, `*.webm.enc`, and `mobile-app/android/app/gtst-plus-upload.keystore`.

### New Files
- [`backend/test/recordingRls.test.js`](../../backend/test/recordingRls.test.js) — PostgreSQL RLS verification test executing `SELECT`, `INSERT`, `UPDATE`, and `DELETE` across all 5 recording tables using an actual non-superuser role equivalent to production `gtst_app_user` (`NOSUPERUSER NOINHERIT NOBYPASSRLS`), alongside `authenticated`, `anon`, and authorized `service_role`.
- [`docs/deployment/GTST_RECORDING_BLOCKER_REMEDIATION_REPORT.md`](./GTST_RECORDING_BLOCKER_REMEDIATION_REPORT.md) — This report.

---

## 2. Detailed Summary of Code-Level Fixes

### Phase 1 — Production S3 Fail-Closed Correction
- **Root Cause Fixed:** Previously, `S3StagingStore.isS3Backend()` returned `false` whenever `S3_RECORDING_STAGING_BUCKET` was unset — even under `NODE_ENV=production` — causing segments and reads to silently write to or read from `.gtst-recording-staging`. `putStagedSegment()` also contained a fallback string `"gtst-recording-staging"`.
- **Remediation:**
  - `S3StagingStore` constructor and every storage method (`putStagedSegment`, `getStagedSegment`, `headStagedSegment`, `deleteStagedSegment`, `isS3Backend`, `verifyPermissions`) call `assertValidConfiguration()`.
  - Under `NODE_ENV=production`, missing `S3_RECORDING_STAGING_BUCKET` throws `S3_STAGING_NOT_CONFIGURED`; `mode: "local"` or `bucket === "local-staging"` throws `S3_STAGING_LOCAL_FORBIDDEN_IN_PROD`; malformed bucket names throw `S3_STAGING_INVALID_BUCKET`; malformed `AWS_REGION` throws `S3_STAGING_INVALID_REGION`; whitespace in `RECORDING_KMS_KEY_ID` throws `S3_STAGING_INVALID_KMS_KEY`.
  - No fallback write to disk occurs inside `putStagedSegment()` when S3 fails; errors propagate directly so the durable queue marks the job `RETRY_WAIT` without data corruption or silent local leakage.
  - Existing SSE encryption (`aws:kms` when `RECORDING_KMS_KEY_ID` / `AWS_KMS_KEY_ID` is set, else `AES256`) and archive-verified deletion guard (`verifiedArchived && pikpakVerifiedAt` + `RECORDING_S3_RETENTION_MIN_MS`) remain intact.
- **Test Proof (`backend/test/recordingSystem.test.js`, Test 5):**
  1. `NODE_ENV=production` + missing bucket throws `S3_STAGING_NOT_CONFIGURED` on `new S3StagingStore()` and `createRecordingRuntime()`.
  2. `NODE_ENV=production` + valid bucket + valid region selects `aws_s3`, enforces `HeadBucketCommand`, encrypts objects with `aws:kms` + `SSEKMSKeyId`, and deletes only after `verifiedArchived && pikpakVerifiedAt`.
  3. `NODE_ENV=test` without bucket uses `local_staging_dev_test`.
  4. S3 `PutObjectCommand` 503 failure in production rejects with the S3 error and writes **zero** files to local disk (`ENOENT` verified).

### Phase 2 — RDS Repository Allowlist
- **Root Cause Fixed:** `TABLE_SCHEMA` in `rdsExamRepository.js` omitted the 5 recording tables introduced in `032_exam_recordings.sql`, preventing RDS-mode persistence for recording metadata, upload queue jobs, and audit logs.
- **Remediation:** Added `exam_recording_sessions`, `exam_recording_tracks`, `exam_recording_segments` (`jsonb: ["codec_info"]`), `recording_upload_jobs`, and `recording_audit_logs` (`jsonb: ["details"]`) to `TABLE_SCHEMA` with exact foreign keys matching `032_exam_recordings.sql`. Existing table allowlist check (`Unsupported table`) was preserved untouched.
- **Test Proof (`backend/test/rdsExamRepository.test.js`, Test 4):** Verified full insert/select/update/delete, JSONB serialization (`codec_info`, `details`), `RecordingRepository.getRecordingDetail()` against real PGlite migrations (`001`–`032`), and rejection (`/Unsupported table/`) for `unknown_arbitrary_table`, `pg_shadow`, and SQL-injection attempts (`exam_recording_sessions; DROP TABLE exams;`).

---

## 3. PostgreSQL RLS Analysis & Test Evidence (Phase 3)

### Stopped Architectural Decision — No Permissive Policies Invented
Per Phase 3 rules (*"If the existing identity/session context cannot support safe RLS policies, stop and report the missing design decision instead of inventing permissive policies"*):
- **Inspected State:**
  - `backend/sql/rds_app_role.sql` creates a single pooled application role `gtst_app_user` (`NOSUPERUSER NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`).
  - Existing migrations `001`–`031` grant `gtst_app_user` table privileges paired with permissive `USING (true) WITH CHECK (true)` policies, leaving tenant/student/admin isolation in Node/Express middleware.
  - Neither `backend/src/config/rds.js`, `backend/src/database/rdsExamRepository.js`, `backend/src/middleware/adminJwtAuth.js`, `backend/src/middleware/studentAuth.js`, nor `backend/src/modules/recording/recording.repository.js` executes `SET LOCAL` per-transaction caller claims (`gtst.actor_role`, `gtst.admin_id`, `gtst.candidate_id`).
- **Why Permissive `USING (true)` Was Rejected:** Adding `USING (true)` on `gtst_app_user` would give every code path sharing the RDS connection pool unrestricted `SELECT`/`INSERT`/`UPDATE`/`DELETE` access to all students' webcam/screen recordings and audit trails, violating strict admin-only playback/audit isolation in PostgreSQL.
- **Preserved Migration State (`032_exam_recordings.sql` & rollback):** Both [`032_exam_recordings.sql`](../../backend/sql/032_exam_recordings.sql) and [`rollback/032_exam_recordings_rollback.sql`](../../backend/sql/rollback/032_exam_recordings_rollback.sql) remain unmodified, keeping RLS enabled (`relrowsecurity = true`), `anon`/`authenticated` revoked, and zero permissive policies on `gtst_app_user`.
- **Missing Design Decision Required Before Production RDS Recording Enablement:**
  1. **Option A (Recommended — Role Separation):** Create a dedicated least-privilege PostgreSQL role (e.g., `gtst_recording_service`) used exclusively by `StudentRecordingWorker` and verified `adminJwtAuth` recording routes via a separate DB pool, keeping `gtst_app_user` completely denied (`0` policies / revoked) on all 5 recording tables.
  2. **Option B (Transaction GUC Context):** Propagate signed Express auth/worker actor metadata via `AsyncLocalStorage` into `rdsExamRepository` transactions (`SET LOCAL gtst.actor_role = 'ADMIN' | 'WORKER'`), and add GUC-scoped RLS policies plus append-only protection (`NO UPDATE`/`NO DELETE`) on `recording_audit_logs` alongside composite policy indexes.

### Real PostgreSQL 17 Non-Superuser RLS Test Results (`recordingRls.test.js`)
Executed on disposable PostgreSQL 17 (`127.0.0.1:15432`) after applying real migrations `001`–`032` with `gtst_app_user` verified as `rolsuper = false`, `rolinherit = false`, `rolbypassrls = false`:

| Table | `service_role` (`BYPASSRLS`) SELECT/INSERT/UPDATE/DELETE | `gtst_app_user` (`rolbypassrls=false`, unattributed) | `authenticated` & `anon` |
|---|---|---|---|
| `exam_recording_sessions` | Allowed (`rowCount >= 1`) | `SELECT`: `0` rows · `UPDATE`: `0` rows · `DELETE`: `0` rows · `INSERT`: rejected (`42501`) | All 4 verbs rejected (`42501`) |
| `exam_recording_tracks` | Allowed (`rowCount >= 1`) | `SELECT`: `0` rows · `UPDATE`: `0` rows · `DELETE`: `0` rows · `INSERT`: rejected (`42501`) | All 4 verbs rejected (`42501`) |
| `exam_recording_segments` | Allowed (`rowCount >= 1`) | `SELECT`: `0` rows · `UPDATE`: `0` rows · `DELETE`: `0` rows · `INSERT`: rejected (`42501`) | All 4 verbs rejected (`42501`) |
| `recording_upload_jobs` | Allowed (`rowCount >= 1`) | `SELECT`: `0` rows · `UPDATE`: `0` rows · `DELETE`: `0` rows · `INSERT`: rejected (`42501`) | All 4 verbs rejected (`42501`) |
| `recording_audit_logs` | Allowed (`rowCount >= 1`) | `SELECT`: `0` rows · `UPDATE`: `0` rows · `DELETE`: `0` rows · `INSERT`: rejected (`42501`) | All 4 verbs rejected (`42501`) |

*(Note: This also proves that if `RECORDING_ENABLED=true` were turned on against AWS RDS today while connecting purely as `gtst_app_user`, default-deny RLS blocks `RecordingRepository` writes with PostgreSQL `42501` until Option A or Option B is implemented and approved.)*

### Migration, Rollback & Re-Apply Verification on PostgreSQL 17
- Applied all **32 migrations** (`001_exam_schema.sql` through `032_exam_recordings.sql`) on fresh DB -> verified all `5` recording tables exist.
- Executed `backend/sql/rollback/032_exam_recordings_rollback.sql`, `031_multishard_allocation_and_answer_versioning_rollback.sql`, and `030_question_images_rollback.sql` -> verified `0` recording tables remained.
- Re-applied `030` -> `031` -> `032` and re-ran `032_exam_recordings.sql` idempotently -> verified all `5` recording tables restored cleanly (`exit code 0`).

---

## 4. Git Hygiene & Sanitized Secret Scan Results (Phase 4)

### `.gitignore` Verification (`git check-ignore -v`)
Every required rule is now active and verified:
- `.gtst-recording-staging/` -> matched by `.gitignore:40:.gtst-recording-staging/`
- `scratch/` -> matched by `.gitignore:35:scratch/`
- `.tmp-rec-work/` and `.tmp-test/` -> matched by `.gitignore:37:.tmp-*` (plus explicit `.tmp-rec-work/` at line 36)
- `test.webm` -> matched by `.gitignore:41:*.webm`
- `test.webm.enc` -> matched by `.gitignore:42:*.webm.enc`
- `mobile-app/android/app/gtst-plus-upload.keystore` -> matched by `.gitignore:45:mobile-app/android/app/gtst-plus-upload.keystore`

### Tracked History & Local Secret Files Inspection
- `git ls-files` and `git log --all` confirmed **0 matching recording artifacts or keystores** (`.gtst-recording-staging/`, `scratch/`, `.tmp-rec-work/`, `*.webm`, `*.webm.enc`, `mobile-app/android/app/gtst-plus-upload.keystore`, `*.keystore`, `*.jks`) are tracked or were ever committed in Git history.
- Tracked env/cert files remain templates or public RDS CA bundle only (`.env.example`, `admin-frontend/.env.example`, `backend/.env.example`, `backend/certs/global-bundle.pem`).
- `backend/.env` and `mobile-app/android/app/gtst-plus-upload.keystore` exist locally on disk and both report `git_ignored=True`.
- **Safe Remediation Guidance (if a keystore or secret is ever committed in another branch/remote):** Do not rewrite with `git rm` alone on shared history; use `git filter-repo` (or BFG Repo-Cleaner), force-push with team coordination, and rotate the compromised signing key / credential immediately.
- **Sanitized Secret Scan:** Scanned **518** non-binary tracked + untracked source/config/doc files. **0 live secrets** detected. Two expected safe mock/documentation matches only: placeholder test key `AKIATESTLOCALFIXTURE` at `backend/test/multiShardIntegration.test.js:15` and its reference in `docs/deployment/GTST_RECORDING_PRODUCTION_READINESS_REPORT.md:55`.

---

## 5. Regression Verification Results (Phase 5)

All checks below were executed sequentially **after** all Phase 1–4 code and `.gitignore` edits, completing with **exit code 0** (except the intentionally fail-closed WebDAV spike with unset credentials):

| Suite / Check | Outcome | Exact Count / Measured Output | Notes / Comparison vs Prior Audit |
|---|---|---|---|
| **Backend Sequential `.test.js`** (`node --test --test-concurrency=1 test/*.test.js`) | **PASS** (Exit `0`) | **148 passed, 0 failed, 14 skipped** (162 total) | Skipped 14 are the PG-URL-gated tests (`13` concurrency + `1` RLS) executed and passed separately below against PG17; includes added S3 fail-closed & RDS recording table tests. |
| **Backend Sequential `.test.cjs`** (`node --test --test-concurrency=1 test/*.test.cjs`) | **PASS** (Exit `0`) | **9 passed, 0 failed, 0 skipped** | Fencing, outbox, failover safety injections intact. |
| **Recording System Suite** (`node --test test/recordingSystem.test.js`) | **PASS** (Exit `0`) | **5 passed, 0 failed** | Includes new 4-scenario Production S3 fail-closed & encryption test. |
| **RDS Exam Repository Suite** (`node --test test/rdsExamRepository.test.js`) | **PASS** (Exit `0`) | **4 passed, 0 failed** | Includes new CRUD + JSONB + injection rejection test for all 5 recording tables. |
| **PG17 Concurrency Suite** (`TEST_DATABASE_URL=... postgres.concurrency.test.js`) | **PASS** (Exit `0`) | **13 passed, 0 failed, 0 skipped** | Executed against disposable local PG17 (`127.0.0.1:15432`). |
| **PG17 Non-Superuser RLS Suite** (`TEST_DATABASE_URL=... recordingRls.test.js`) | **PASS** (Exit `0`) | **1 passed, 0 failed** | Verified `gtst_app_user (rolbypassrls=false)`, `anon`, `authenticated`, and `service_role`. |
| **PG17 Migrations, Rollback & Re-Apply** | **PASS** (Exit `0`) | `32` migrations up -> rollback `032..030` -> re-apply `030..032` + idempotent `032` | `0` leftover temp DBs or PG17 processes. |
| **Admin Frontend** (`typecheck`, `lint`, `build`) | **PASS** (Exit `0`) | Typecheck clean · `0` lint errors (`26` warnings across 59 files) · Vite build `7.95s` | Zero errors introduced. |
| **Student Frontend** (`npm test`, `lint`, `build`) | **PASS** (Exit `0`) | **49/49 tests passed** · `0` lint errors (`9391` warnings across 351 files) · Vite build `791ms` | All student core & proctoring tests green. |
| **Cloudflare SFU Browser E2E** (`node test/cloudflare-sfu-browser-e2e.mjs`) | **PASS** (Exit `0`) | **8/8 scenarios passed** (`1m12s`) | Camera, screen share, 2-way audio, multi-grid, unauth reject, reconnect, alerts, exam flow. |
| **Recording Live Browser E2E** (`node test/recording-live-browser-e2e.mjs`) | **PASS** (Exit `0`) | **PASS (`1m1s`)**: `18` archived segments, `24` audit logs, `zeroLiveCardRemount: true`, `examSubmittedDuringOutage: true` | Verified decrypted camera (`640x480`) + screen (`640x360`) playback in Chrome Admin UI and leftover temp dir cleaned. |
| **Recording Capacity Benchmark** (`node backend/scripts/recordingCapacityBenchmark.js`) | **PASS** (Exit `0`) | **440 segments** archived across `1 -> 4 -> 10 -> 25 -> 50 -> 130` students (`18s`) | `263.37 MB/student/hr`, `33.44 GB/hr` (130 students), `100.32 GB` (3-hr exam), `79.78 Mbps` SFU egress, `4` workers recommended. |
| **PikPak WebDAV Spike (Unconfigured)** (`node backend/scripts/pikpakWebdavSpike.js`) | **FAIL-CLOSED** (Exit `1`) | `PIKPAK_WEBDAV_NOT_CONFIGURED` | Confirmed fail-closed behavior with unset credentials. |

---

## 6. External Infrastructure Checklist & Soak Test Status (Phase 6)

No credentials, bucket names, KMS keys, or endpoint URLs were invented or written to production config. Production `RECORDING_ENABLED` remains unset/disabled.

| Prerequisite | Current Status | Exact Required Action Before Approval |
|---|---|---|
| **1. Writable WebDAV or Alternative Archive Destination** | **BLOCKED** | Provision either a verified writable RFC 4918 WebDAV server (`OPTIONS/MKCOL/PUT/GET/HEAD` — note official consumer PikPak WebDAV is read-only) or approve an alternative durable archive backend (e.g. direct S3 Lifecycle to Glacier/Deep Archive). |
| **2. Real External WebDAV Upload & SHA-256 Verification** | **BLOCKED** | Populate `PIKPAK_WEBDAV_URL`, `PIKPAK_WEBDAV_USERNAME`, `PIKPAK_WEBDAV_PASSWORD`, `PIKPAK_RECORDING_ROOT` in staging/secret store and run `node backend/scripts/pikpakWebdavSpike.js` to verify remote `PUT`, `GET`, byte-for-byte SHA-256 checksum, and monthly connected-app upload quota allowance (`PIKPAK_QUOTA_SAFETY_PERCENT`). |
| **3. Confirmed AWS Account ID & Approved Region** | **BLOCKED** | Confirm exact target AWS account ID (`SHARD_1`–`SHARD_4` / central archive account) and confirm region (`AWS_REGION=ap-southeast-2` or approved region). |
| **4. Private S3 Staging Bucket** | **BLOCKED** | Provision a private AWS S3 bucket (`S3_RECORDING_STAGING_BUCKET`) with Block All Public Access, bucket encryption enabled, TLS-only bucket policy, and set `S3_RECORDING_STAGING_BUCKET` in staging/production secrets. |
| **5. KMS Key & Least-Privilege IAM Permissions** | **BLOCKED** | Provision AWS KMS CMK (`RECORDING_KMS_KEY_ID`) + EC2 instance-profile IAM policy allowing strictly `s3:HeadBucket`, `s3:PutObject`, `s3:GetObject`, `s3:HeadObject`, `s3:DeleteObject` (for archive cleanup) on the staging bucket prefix, plus `kms:GenerateDataKey` and `kms:Decrypt` on the CMK; verify via `S3StagingStore.verifyPermissions()`. |
| **6. Production RDS RLS & Schema Validation** | **BLOCKED** | Select RLS Option A (`gtst_recording_service` role) or Option B (`SET LOCAL gtst.actor_role` GUC policies), update `032` + rollback SQL accordingly, re-test on PG17 `rolbypassrls=false`, then apply approved `032` migration to staging RDS first. |
| **7. Dedicated Staging Host Resources** | **BLOCKED** | Current Windows host measured **`1444 MB` free RAM / `1424 MB` free virtual commit**, **`0.03 GB` free on `C:`**, and **`2.62 GB` free on `D:`** (prior 4-tab `60.5m` Chromium soak stopped around `44.18m` under host commit pressure). Provision a staging VM/EC2 instance with **`>= 4 GB` free memory/commit** and **`>= 3 GB` free disk space**. |
| **8. Full Continuous Soak (`REC_SOAK_MINUTES=60.5`)** | **NOT PASSED / BLOCKED** | Execute `REC_SOAK_MINUTES=60.5 node test/recording-continuous-soak.mjs` end-to-end (exit code `0`) on the >=4 GB RAM / >=3 GB disk staging host against the writable archive endpoint, verifying zero unexplained recording gaps, zero duplicate segments, worker restart recovery, and zero blank streams. |

---

## 7. Deployment Risks & Rollback Plan

### Identified Deployment Risks
1. **PostgreSQL `42501` Write Failure Risk if Enabled Today:** Because `032_exam_recordings.sql` intentionally retains default-deny RLS for `gtst_app_user`, enabling `RECORDING_ENABLED=true` on RDS without completing RLS Option A or Option B will cause recording DB writes to fail with `42501` (live exam submission remains isolated via [`liveInvigilation.controller.js`](../../backend/src/controllers/liveInvigilation.controller.js) runtime isolation, `try/catch` guards, and separate queue/worker lifecycle).
2. **Backend Startup Exit in Production Without S3 Bucket:** By design (`Phase 1` fail-closed fix), setting `RECORDING_ENABLED=true` in `NODE_ENV=production` without a valid `S3_RECORDING_STAGING_BUCKET` and valid bucket permissions immediately terminates startup (`process.exit(1)`). Leave `RECORDING_ENABLED=false` (or unset) until external AWS resources are verified.
3. **Egress & Worker Saturation Above 130 Concurrent Examinees:** Capacity benchmarking shows `~614 kbps` combined (`camera + screen`) per student -> **`~79.78 Mbps` SFU egress** and **`~33.44 GB/hr`** across 130 students, requiring **4 recording workers** with shard partitioning.

### Immediate Rollback Steps
1. **Zero-Downtime Application Disablement:** Set `RECORDING_ENABLED=false` in backend environment variables and restart the Node process manager (`pm2`/`systemd`). Exam portal, Cloudflare Realtime SFU live streaming, exam timers, answer saving, and RDS failover continue operating unchanged.
2. **Revert Code Changes (if pre-cutover):** `git checkout -- backend/src/modules/recording/recording.s3Staging.js backend/src/modules/recording/recording.service.js backend/src/server.js backend/src/database/rdsExamRepository.js` (or revert release branch commit).
3. **Database Rollback (only when no active recording retention is required):** Run [`backend/sql/rollback/032_exam_recordings_rollback.sql`](../../backend/sql/rollback/032_exam_recordings_rollback.sql) to cleanly drop the 5 recording tables (`exams`, `exam_candidates`, `exam_sessions`, `exam_answers` are untouched).

---

## 8. Final Acceptance Verdict

**FINAL STATUS: `BLOCKED`**

Code-level blockers verified in Phases 1–4 (fail-closed S3 staging, RDS 5-table allowlist, real PG17 `gtst_app_user` non-superuser RLS proof + architectural decision documentation, `.gitignore` rules, and sanitized secret scan) are fixed and verified. Transitioning to `READY FOR CONTROLLED PRODUCTION ROLLOUT` requires completing all 8 external prerequisites in Section 6 (writable WebDAV/archive endpoint, live WebDAV SHA-256 verification, AWS S3 bucket + KMS + IAM provisioning, RDS RLS Option A/B implementation & approval, and passing the full `REC_SOAK_MINUTES=60.5` soak test on a >=4 GB RAM / >=3 GB disk staging host).
