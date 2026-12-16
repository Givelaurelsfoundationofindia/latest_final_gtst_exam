# GTST+ Independent Live Exam Recording System — Production Readiness Review

**Branch:** `release/live-invigilation-prod-ready`  
**Audit Date:** 2026-12-09  
**Deployment Status:** **BLOCKED** — *Not ready for controlled production rollout until all external dependencies, RDS/S3 hardening items, and a complete 60.5-minute staging soak pass.*  
**Production Actions Taken:** None (no deployment, no service restarts, no production migrations, `RECORDING_ENABLED` remains disabled/unset, no credentials modified).

---

## 1. Final Acceptance Decision

Per the release gate criteria, the subsystem is classified as **BLOCKED** for production rollout due to the following unresolved requirements:

1. **Missing & Unverified External Storage/KMS Infrastructure:** `PIKPAK_WEBDAV_URL`, `PIKPAK_WEBDAV_USERNAME`, `PIKPAK_WEBDAV_PASSWORD`, `S3_RECORDING_STAGING_BUCKET`, and `RECORDING_KMS_KEY_ID` are absent from backend runtime configuration. Official PikPak WebDAV is read-only (`GET`/`PROPFIND`/`HEAD`/`OPTIONS`), so live archive upload capability and monthly transfer quotas remain unverified against a real writable remote endpoint.
2. **Incomplete Full 60.5-Minute Continuous Soak:** Under `task-6959` (`REC_SOAK_MINUTES=60.5`), the test ran continuously for **`44.18` minutes** (`190/190` captured/archived segments, `0` blank feeds, `143.3 MB` Node RSS) before terminating early at `45m` (`DYN_JOIN_LEAVE_3`) from host Windows virtual-commit exhaustion (`0.64 GB`–`1.1 GB` free commit and `0.06 GB`–`0.35 GB` free on `C:`). The updated telemetry harness (`task-7135`) passed `100%` (`56/56` archived) in `1.5m` smoke mode; a subsequent Chromium 4th-tab run (`task-7192`) after the `BASELINE` TX/RX rate initialization tweak hit Chromium `Target.targetCrashed (errorCode: 7)` on the same low-commit host.
3. **Production AWS RDS Compatibility Blockers Discovered During Review:**
   - [`rdsExamRepository.js`](../../backend/src/database/rdsExamRepository.js#L8-L220) `TABLE_SCHEMA` allowlist does **not** yet declare the five `032` tables (`exam_recording_sessions`, `exam_recording_tracks`, `exam_recording_segments`, `recording_upload_jobs`, `recording_audit_logs`), which will reject queries under `EXAM_DB_DRIVER=rds`.
   - [`032_exam_recordings.sql`](../../backend/sql/032_exam_recordings.sql#L202-L229) enables Row Level Security and grants table privileges to `gtst_app_user` (`rolbypassrls: false`), but defines **no `CREATE POLICY` rules for `gtst_app_user`** (unlike [`rds_app_role.sql`](../../backend/sql/rds_app_role.sql#L98-L142)); production RDS connections authenticating as `gtst_app_user` would be default-denied by RLS until policies are added.
   - [`recording.s3Staging.js`](../../backend/src/modules/recording/recording.s3Staging.js#L48-L104) falls back to local filesystem staging (`.gtst-recording-staging`) when `S3_RECORDING_STAGING_BUCKET` is unset even in `NODE_ENV=production`, rather than failing closed like [`recording.crypto.js`](../../backend/src/modules/recording/recording.crypto.js#L26-L30).
   - **AWS Account ID & Region Ambiguity:** Existing project docs reference conflicting AWS accounts/regions across environments ([`GTST_AWS_RESOURCE_INVENTORY.md`](../GTST_AWS_RESOURCE_INVENTORY.md) lists `381183037687`/`188820299413` in `ap-southeast-2`; [`production-cutover-plan.md`](../production-cutover-plan.md) / [`security-checklist.md`](../security-checklist.md) describe `ap-south-1` `i-0166ad5ddfd2426d9`; earlier 4-account setup notes listed `438172062455`, `103316335919`, `927725693671`, `440783445214` in `ap-southeast-2`). Target production AWS account ID(s) and region must be explicitly confirmed prior to S3/KMS/IAM provisioning.

---

## 2. Phase 1 — Read-Only Production Readiness Audit

### 2.1 Complete Git Working Tree Inventory
- **Branch:** `release/live-invigilation-prod-ready`
- **Staged Changes:** `0` (`(none)`)
- **Modified Tracked Files:** `45` | **Added/Deleted/Renamed:** `0` | **Untracked Files:** `1,866` (`1,911` total entries)

#### Recording Subsystem Files (Created/Modified)
- **Backend Engine (`backend/src/modules/recording/`):**
  - `recording.controller.js`, `recording.crypto.js`, `recording.encoder.js`, `recording.health.js`, `recording.metrics.js`, `recording.pikpak.js`, `recording.queue.js`, `recording.recovery.js`, `recording.repository.js`, `recording.routes.js`, `recording.s3Staging.js`, `recording.service.js`, `recording.worker.js`
- **Backend Integration & Schema:**
  - `backend/src/server.js`, `backend/src/controllers/liveInvigilation.controller.js`, `backend/src/utils/invigilationHelpers.js`
  - `backend/package.json`, `backend/package-lock.json`
  - `backend/sql/032_exam_recordings.sql`, `backend/sql/rollback/032_exam_recordings_rollback.sql`
  - `backend/test/helpers/memorySupabase.js`, `backend/test/realMigrations.test.js`, `backend/test/recordingSystem.test.js`
- **Admin Dashboard (`admin-frontend/`):**
  - `admin-frontend/src/newadmin/pages/RecordingsPage.tsx`, `admin-frontend/src/services/recordings.ts`, `admin-frontend/src/newadmin/App.tsx`, `admin-frontend/src/newadmin/lib/nav.ts`
- **Spikes, Benchmarks & Soak Suites:**
  - `backend/scripts/cloudflareRecordingSpike.js`, `backend/scripts/pikpakWebdavSpike.js`, `backend/scripts/recordingCapacityBenchmark.js`
  - `test/recording-live-browser-e2e.mjs`, `test/recording-continuous-soak.mjs`

#### Concurrent / Pre-Existing Branch Modifications & Untracked Workspace Artifacts
- **Modified tracked (`M`):** `admin-frontend/` (`11` files across Live Invigilation store/UI, questions, student data, sockets, vite config), `backend/` (`24` files across failover, sharding, auth, live invigilation controllers/routes, tests), `src/` (`8` files across exam/auth/invigilation client), root `package.json` & `package-lock.json`.
- **Untracked (`??` by top-level path):**
  - `apk_extracted/` (`1,562`), `mobile-app/` (`129`), `backend/` (`83` — migrations `028–032`, sharding/monitoring modules, diagnostic scripts), `docs/` (`23`), `deploy/` (`16`), `admin-frontend/` (`13`), `test/` (`13`), `infra/` (`2`), `scratch/` (`2` soak JSONL logs), `src/` (`1`), `.env.production.example` (`1`), plus untracked root APK/AAB/tarball/debug artifacts (`gtst-plus-*.apk`, `gtst-plus-release.aab`, `mobile-app.zip`, `staging-backend.tar.gz`, `update-*.tar.gz`, `patch_dex.py`, `repackage_*.py`, `phase2_audit_results.json`, `phone_screen*.png`, `test-bundle*`).

### 2.2 Secret & `.gitignore` Audit (Sanitized — No Values Logged)
Scanned **490** non-binary source, config, SQL, IAC, and documentation files across tracked and untracked paths:

| Audit Area | Result | Details |
|---|---|---|
| **Hardcoded Live Cloud/API Secrets** | **PASS (`0` found)** | Zero live Cloudflare tokens/App IDs, Supabase service keys, JWT secrets, or DB passwords in tracked or untracked source/docs. (`AKIATESTLOCALFIXTURE` in `backend/test/multiShardIntegration.test.js:15` is an offline unit mock.) |
| **Environment File Exposure** | **PASS (`gitignored`)** | `.env`, `backend/.env`, `mobile-app/.env`, `backend-backup-*/.env`, and `GTST-EXAM-MOCK-2.pem` are all excluded by `.gitignore` (`gitTracked=false`). `backend/.env` defines `PORT`, `REGISTRATION_SUPABASE_URL`, `REGISTRATION_SUPABASE_SERVICE_ROLE_KEY`, `EXAM_SUPABASE_URL`, `EXAM_SUPABASE_SERVICE_ROLE_KEY`, `STUDENT_JWT_SECRET`, `STUDENT_JWT_EXPIRES_IN`, `ADMIN_JWT_SECRET`, `ADMIN_JWT_EXPIRES_IN`, `ADMIN_ALLOWED_ORIGINS`, `CLOUDFLARE_REALTIME_APP_ID`, `CLOUDFLARE_REALTIME_API_TOKEN` — **none** of the recording/S3/KMS/PikPak variables exist in `backend/.env` or `backend/.env.production.example`. |
| **`.gitignore` Coverage Gaps** | **ACTION NEEDED** | `git check-ignore -v` confirmed **NOT IGNORED**: `.gtst-recording-staging/`, `.tmp-rec-work/`, `scratch/`, `*.webm`, `*.webm.enc`, and `mobile-app/android/app/gtst-plus-upload.keystore`. Must add rules to `.gitignore` before any `git add` so local staging/temp recordings and keystores cannot be staged accidentally. |
| **Debug / Admin Routes** | **REVIEWED (`SAFE`)** | All `/api/admin/recordings/*` routes require `adminJwtAuth`. `POST /api/admin/recordings/spike/webdav` uses configured runtime WebDAV settings (no user-supplied SSRF URL) and writes `ADMIN_RAN_WEBDAV_SPIKE` to `recording_audit_logs`. |
| **Crypto Dev Fallback** | **PASS (Fail-Closed)** | [`recording.crypto.js`](../../backend/src/modules/recording/recording.crypto.js#L26-L34) explicitly throws `RECORDING_CRYPTO_NOT_CONFIGURED` in `NODE_ENV=production` unless `RECORDING_KMS_KEY_ID` (`AWS_KMS_KEY_ID`) or `RECORDING_MASTER_KEY` is present; dev key derivation is unreachable in production. |
| **S3 Staging Dev Fallback** | **GAP (Fail-Open)** | [`recording.s3Staging.js`](../../backend/src/modules/recording/recording.s3Staging.js#L48-L52) falls back to local disk if `S3_RECORDING_STAGING_BUCKET` is empty without checking `NODE_ENV === "production"`. |
| **Live Invigilation Tables Fallback** | **INFO** | [`liveInvigilation.controller.js`](../../backend/src/controllers/liveInvigilation.controller.js#L16-L32) drops to an in-memory store if `024`/`025` tables return `PGRST205`/`42P01`; production RDS must have `024`, `025`, and `032` applied. |

---

## 3. Phase 2 — External Dependency Verification Checklist

- [ ] **Writable RFC 4918 WebDAV Archive Endpoint** — **BLOCKED**: `node backend/scripts/pikpakWebdavSpike.js` exited `1` (`PIKPAK_WEBDAV_NOT_CONFIGURED`). Endpoint URL, username, and password are unset.
- [ ] **PikPak / Archive Provider Write Capability** — **BLOCKED**: Official PikPak experimental WebDAV only supports read operations (`GET`, `PROPFIND`, `HEAD`, `OPTIONS`) and rejects `PUT`/`MKCOL`. Prompt prohibits bypassing via undocumented private APIs; confirm either a write-capable RFC 4918 WebDAV gateway/provider or authorized write-enabled account before running `pikpakWebdavSpike.js`.
- [ ] **Real WebDAV Auth, Small/Large Upload, Resume & SHA-256 Read-Back Verification** — **BLOCKED** pending above credentials. (Verified locally against both writable and `405` read-only RFC 4918 mock WebDAV servers inside `recordingSystem.test.js`.)
- [ ] **Private AWS S3 Staging Bucket (`S3_RECORDING_STAGING_BUCKET`)** — **BLOCKED**: Bucket not provisioned/configured; Block Public Access, default SSE-KMS encryption, TLS-only bucket policy, and EC2 IAM `s3:PutObject`/`GetObject`/`HeadObject`/`DeleteObject` permissions remain unverified against live AWS.
- [ ] **AWS KMS Key & IAM Permissions (`RECORDING_KMS_KEY_ID`)** — **BLOCKED**: CMK ARN/key ID unset and `kms:GenerateDataKey`/`kms:Decrypt` IAM grant for EC2 recording role not yet verified against live AWS.
- [ ] **Confirmed AWS Deployment Region & Target Accounts** — **BLOCKED**: Reconcile `ap-southeast-2` (multi-shard docs) vs `ap-south-1` (prior cutover docs) and exact production AWS account IDs.
- [ ] **Monthly Upload Quota & `15%` Safety Reserve Verified (`PIKPAK_MONTHLY_UPLOAD_QUOTA_BYTES`, `PIKPAK_QUOTA_SAFETY_PERCENT=15`)** — **BLOCKED**: Defaults conservatively to `1 TB/month` cap (`850 GiB` usable before hard deferral to S3); live account headers (`D:quota-available-bytes`) not yet probed.

---

## 4. Phase 3 — Continuous 60.5-Minute Soak Test Status & Reproducibility

### Reproducible Staging Command
Run on a dedicated Linux/Windows staging host (`>= 4 GB` free RAM/commit headroom, `>= 3 GB` free disk, `ffmpeg`/`ffprobe` on `PATH`, Google Chrome installed, `CLOUDFLARE_REALTIME_APP_ID` + `CLOUDFLARE_REALTIME_API_TOKEN` in `backend/.env`):

```powershell
$env:REC_SOAK_MINUTES = '60.5'
$env:RECORDING_SEGMENT_DURATION_MS = '60000'
node --max-old-space-size=1024 test/recording-continuous-soak.mjs
```

[`recording-continuous-soak.mjs`](../../test/recording-continuous-soak.mjs) drives live Chromium tabs (`S1`, `S2`, dynamic `S3`, and Admin `LiveInvigilation` + `Recordings`) against live Cloudflare Realtime SFU and records per-sample JSONL telemetry to `scratch/rec-soak-60m-metrics.jsonl`: `capturedSegments`, `archivedSegments`, `cameraArchived`, `screenArchived`, `uploadBacklog`, `sequenceGaps`, `duplicateSegments`, `sessionGapEvents`, `blankFeeds`, `diskUsedMb`, `archiveUploadMbps`, `sfuAdminRxMbps`, `nodeCpuPct`, `nodeRssMb`, and `nodeHeapMb`.

### Observed Continuous & Smoke Telemetry

| Run | Scope / Outcome | Key Measured Telemetry |
|---|---|---|
| **`task-6959` (`60.5m` target)** | **Terminated early at `44.18m`** (`42` samples; exit at `45m` during `DYN_JOIN_LEAVE_3`) | `190/190` segments captured & archived, `0` `retryWait`, `0` blank feeds, `143.3 MB` Node RSS, `51.1 MB` heap, CPU `~14–31%`. Passed `DYN_JOIN_LEAVE_1/2`, `S2_RECONNECT_1/2`, `ADMIN_REFRESH_1/2`, `WEBDAV_RECOVER_1`, and `WORKER_RESTART_1` cleanly prior to Windows commit exhaustion (`Fatal process out of memory: Zone` alongside IDE restart). |
| **`task-7135` (`1.5m` enhanced telemetry smoke)** | **PASS (`REC_SMOKE_EXIT=0`)** | `56/56` archived (`27` camera, `29` screen), `maxUploadBacklog: 2`, `sequenceGapCount: 0`, `duplicateSegmentCount: 0`, `sessionGapEventsRecorded: 13`, `maxDiskMb: 5.14`, sustained `netTx: 0.399–0.573 Mbps` / `rx: 0.308–0.75 Mbps`, `maxNodeRssMb: 155`, `maxNodeHeapMb: 73.9`, `73.6 MB/student/hr`, all 5 lifecycle/failure drills + exam answer save & submission passed. |
| **`task-7192` (after `BASELINE` rate fix & crash hooks)** | **Stopped early (`REC_SMOKE_EXIT=1`)** | Verified `[BASELINE]` `4/4` archived, `disk=1.28MB`, `netTx=0Mbps`, `rx=0Mbps`, `blank=0`; spawning 4th Chrome tab (`dynTab`) crashed target (`Target.targetCrashed errorCode: 7`) under host commit limit (`0.06 GB` free on `C:`). Syntax check (`node --check test/recording-continuous-soak.mjs`) exited `0`. |

---

## 5. Phase 4 — Storage, Bandwidth, AWS Requirements, Rollback & Deployment Checklist

### 5.1 Observed Storage, Bitrate & Scaling Benchmarks
Measured by [`recordingCapacityBenchmark.js`](../../backend/scripts/recordingCapacityBenchmark.js) (`CAP_BENCH_EXIT=0`, `440/440` segments archived across tiers `1, 4, 10, 25, 50, 130`):

- **Synthetic dual-stream sustained bitrate (`testsrc` 640x480 + 1280x720 + 48 kHz audio):** `614 kbps` combined (`250 kbps` cam+mic, `364 kbps` screen) = **`263.37 MB / student / hour`**.
- **Real Chromium live WebRTC VBR observed in smoke tests:** **`55.91`–`123.14 MB / student / hour`** depending on screen motion.
- **130-Student Projected Load:**
  - **Sustained SFU Egress / Recorder Ingress:** `79.78 Mbps`
  - **1-Hour Exam Archive Volume:** `33.44 GB` (`~7–16 GB` under low-motion VBR)
  - **3-Hour Exam Archive Volume:** `100.32 GB` (`~8.6` full 130-student 3-hour exams fit within `850 GiB` usable monthly cap on a `1 TB/month` plan with `15%` safety reserve)
  - **130-Student Benchmark Tier (`260` segments):** `5576 ms` pipeline wall time, `4703 ms` CPU time, `201.2 MB` Node RSS, `181 ms` avg FFmpeg remux -> **recommended `4` horizontally partitioned workers (`RECORDING_WORKER_COUNT=4`, ~33 students/worker)**.

### 5.2 Complete Regression Summary
- **Backend JS (`--test-concurrency=1`):** `146/146` pass, `0` fail, `13` skipped (`postgres.concurrency.test.js`); `9/9` `.test.cjs` pass.
- **PostgreSQL 17 Local:** `13/13` concurrency tests pass; `32/32` migrations + rollback `032` + re-apply `032` pass (`PG_MIG032_EXIT=0`).
- **Frontends:** `admin-frontend` `typecheck` (`0`), `lint` (`0` errors / `26` warnings across `59` files), `build` (`2110` modules); student frontend `49/49` tests, `lint` (`0` errors), `build` (`102` modules).
- **Browser E2E & Stability:** `cloudflare-sfu-browser-e2e.mjs` (`8/8`), `invigilation-enterprise-stability.mjs` (`6/6`, `reloadsDetected: 0`), `recording-live-browser-e2e.mjs` (4/4 phases, `23/23` archived, `zeroLiveCardRemount: true`).

### 5.3 Rollback Plan (Zero Exam Impact)
1. **Immediate Feature Kill-Switch (`< 30s`):** Set `RECORDING_ENABLED=false` in backend `.env` / process manager and reload PM2 (`pm2 reload gtst-backend --update-env`). Live Cloudflare SFU invigilation and exam attempt APIs continue unaffected.
2. **Queue Preservation:** Leave pending `STAGED`/`RETRY_WAIT` jobs in AWS S3 & PostgreSQL (`recording_upload_jobs`) or drain queue worker independently without losing captured video.
3. **Database Schema Rollback (Maintenance Window Only, Zero Active Recording Workers):** Execute [`032_exam_recordings_rollback.sql`](../../backend/sql/rollback/032_exam_recordings_rollback.sql) to drop `recording_audit_logs`, `recording_upload_jobs`, `exam_recording_segments`, `exam_recording_tracks`, and `exam_recording_sessions` without altering any exam attempt, answer, or proctoring tables (`001`–`031`).

### 5.4 Pre-Deployment Remediation & Safe Rollout Gate Checklist
Do **not** enable `RECORDING_ENABLED=true` until every item below is completed in order:
1. Confirm target AWS Account IDs and region (`ap-southeast-2` vs `ap-south-1`).
2. Provision private AWS S3 staging bucket (`BlockPublicAccess`, SSE-KMS default encryption, bucket HTTPS policy) and AWS KMS CMK (`kms:GenerateDataKey`, `kms:Decrypt`), granting least-privilege IAM permissions strictly to recording EC2 instances.
3. Resolve archive WebDAV endpoint compatibility (supply writable RFC 4918 WebDAV URL + credentials or approved writable gateway) and pass `node backend/scripts/pikpakWebdavSpike.js`.
4. Add the 5 migration `032` tables to `TABLE_SCHEMA` in [`rdsExamRepository.js`](../../backend/src/database/rdsExamRepository.js) and add `CREATE POLICY ... TO gtst_app_user` RLS policies alongside migration [`032_exam_recordings.sql`](../../backend/sql/032_exam_recordings.sql) (verified with a non-superuser `gtst_app_user` connection test).
5. Enforce fail-closed `S3_RECORDING_STAGING_BUCKET` validation in [`recording.s3Staging.js`](../../backend/src/modules/recording/recording.s3Staging.js) / startup when `NODE_ENV=production` & `RECORDING_ENABLED=true`, and update root/`.gitignore` + `backend/.env.production.example`.
6. Apply migration `032` + `gtst_app_user` RLS policies in staging RDS, complete the full **60.5-minute continuous soak** (`REC_SOAK_MINUTES=60.5`) with exit code `0` on a staging host with adequate RAM/disk, and verify admin playback end-to-end before controlled production enablement (`RECORDING_ENABLED=true` on one canary shard first).
