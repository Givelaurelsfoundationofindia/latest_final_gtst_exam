# GTST+ Recording — PikPak-Only Permanent Video Storage Staging Report

**Branch:** `release/live-invigilation-prod-ready`  
**Approved AWS Region:** `ap-south-1`  
**Phase 1 PikPak Capability Verdict:** **`PIKPAK_UPLOAD_BLOCKED`**  
**Final Staging Status:** **`STAGING_BLOCKED`**

> [!IMPORTANT]
> Production recording remains disabled (`RECORDING_ENABLED` is not enabled), no production deployment or production RDS migration was performed, and **AWS S3 has been completely removed/disabled as a recording video storage or fallback target**.

---

## 1. Approved Architecture Implementation (PikPak-Only, Zero AWS S3)

| Component | Implemented Role | Verification |
|---|---|---|
| **PikPak (RFC 4918 WebDAV)** | **Sole permanent video archive** for completed encrypted camera and screen segments (`PUT` + read-back `GET` + SHA-256 verification before `ARCHIVED`). | Client hardened in [`recording.pikpak.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.pikpak.js); live account test **`PIKPAK_UPLOAD_BLOCKED`** (credentials absent). |
| **AWS EC2 (ap-south-1)** | Independent recording worker, Cloudflare Realtime SFU capture, segmentation, AES-256-GCM / KMS (`ap-south-1`) encryption, temporary encrypted ephemeral disk processing, PikPak upload, and verified-only cleanup. | Implemented in [`recording.s3Staging.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.s3Staging.js) (`EphemeralRecordingStagingStore`), [`recording.worker.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.worker.js), [`recording.crypto.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.crypto.js). |
| **AWS RDS PostgreSQL** | Recording session/track/segment metadata, durable upload queue, PikPak archive paths, checksums, and append-only audit logs under Option A RLS (`033`). Never stores video binaries. | Migration [`033_exam_recording_rls_option_a.sql`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/sql/033_exam_recording_rls_option_a.sql) preserved untouched. |
| **AWS S3** | **Disabled for recording videos.** Zero `@aws-sdk/client-s3` imports or calls remain inside `backend/src/modules/recording/`. Any attempt to set `S3_RECORDING_STAGING_BUCKET`, `mode: "s3"`, or an S3 client/bucket fails closed with `RECORDING_S3_DISABLED`. | Verified via static scan (`ZERO_S3_SDK_REFS_IN_RECORDING_MODULE`) and automated assertions in [`recordingSystem.test.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/test/recordingSystem.test.js). |

---

## 2. Phase 1 — PikPak Upload Capability Verification

### 2.1 Live PikPak Test Account Verification Result: `PIKPAK_UPLOAD_BLOCKED`

Executed [`backend/scripts/verifyPikpakUploadCapability.cjs`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/scripts/verifyPikpakUploadCapability.cjs) against the current environment (`backend/.env` and process environment):

- **Exit Code:** `2`
- **Status:** `PIKPAK_UPLOAD_BLOCKED`
- **Configured:** `false` (`PIKPAK_WEBDAV_URL`, `PIKPAK_WEBDAV_USERNAME`, and `PIKPAK_WEBDAV_PASSWORD` are not present in `backend/.env` or process environment).
- **Result:** Live authentication, directory creation, WebDAV `PUT`, large WebM upload, retry, duplicate handling, download read-back, SHA-256 check, quota probe, and disposable file deletion against a real PikPak account **could not be executed** and cannot be assumed.
- **No S3 Substitution:** Per policy, AWS S3 was not substituted.

> [!WARNING]
> Do not assume official PikPak WebDAV endpoints support `MKCOL`/`PUT`/`DELETE`. When approved PikPak test credentials are provisioned in staging, run `node backend/scripts/verifyPikpakUploadCapability.cjs` directly. If the remote endpoint rejects `MKCOL`/`PUT` with HTTP `403`, `405`, or `501`, the verifier will continue reporting `PIKPAK_UPLOAD_BLOCKED`.

### 2.2 Protocol-Level 10-Point Verification (In-Process RFC 4918 WebDAV Harness)

To ensure the client and verifier implementation itself is defect-free prior to live credentials, all 10 required checks were verified in [`backend/test/recordingSystem.test.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/test/recordingSystem.test.js) against both a writable RFC 4918 WebDAV test server and a read-only (`405`) WebDAV server:

| # | Capability Check | Live PikPak Account | Local RFC 4918 Harness (`recordingSystem.test.js`) |
|---|---|---|---|
| 1 | Authentication (`OPTIONS` / Basic Auth) | **BLOCKED (no credentials)** | **PASS** (401 rejection + valid auth verified) |
| 2 | Directory creation (`MKCOL` / `PROPFIND`) | **BLOCKED** | **PASS** |
| 3 | Actual WebDAV `PUT` upload | **BLOCKED** | **PASS** |
| 4 | Large WebM upload | **BLOCKED** | **PASS** (`128 KiB` WebM payload + throughput telemetry) |
| 5 | Interrupted upload and retry | **BLOCKED** | **PASS** (injected transient network reset recovered on retry) |
| 6 | Duplicate upload handling | **BLOCKED** | **PASS** (`HEAD` + `verifyRemoteObject` skips redundant `PUT`, `duplicateSkipped: true`) |
| 7 | Download and read-back (`GET`) | **BLOCKED** | **PASS** |
| 8 | SHA-256 verification | **BLOCKED** | **PASS** (matching digest accepted; mismatch/tampering rejected) |
| 9 | Quota and storage reporting (`PROPFIND` quota properties) | **BLOCKED** | **PASS** (`quota-available-bytes` & `quota-used-bytes` parsed + monthly safety reserve) |
| 10 | Disposable test file deletion (`DELETE`) | **BLOCKED** | **PASS** (deleted and confirmed 404 via `HEAD`; read-only server triggers `PIKPAK_UPLOAD_BLOCKED`) |

---

## 3. Phase 2 — Reliable Recording Pipeline & Retry/Recovery Behavior

Implemented and verified across [`recording.pikpak.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.pikpak.js), [`recording.queue.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.queue.js), [`recording.repository.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.repository.js), and [`recording.recovery.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.recovery.js):

- **Segment-Based Uploads & Durable RDS Queue:** Completed camera and screen segments are encrypted with AES-256-GCM (envelope-wrapped via AWS KMS in `ap-south-1` when `RECORDING_KMS_KEY_ID` is set) and enqueued into `recording_upload_jobs` in PostgreSQL.
- **Bounded Exponential Backoff & Idempotency:** Failed transient uploads transition to `RETRY_WAIT` with bounded exponential backoff + jitter up to `PIKPAK_RETRY_LIMIT`. Duplicate jobs for already-verified segments settle idempotently to `ARCHIVED`; `uploadEncryptedSegment()` checks `headRemoteObject()` + `verifyRemoteObject()` before repeating a `PUT`.
- **Strict Pre-ARCHIVE Verification:** A segment is **never** marked `ARCHIVED` until `verifyRemoteObject()` reads back the uploaded file from PikPak and confirms both exact byte length and SHA-256 digest match.
- **Worker Crash & Restart Recovery:** On restart, `runStartupRecovery()` reclaims expired locks and interrupted sessions, and `RecordingUploadQueue` verifies remote PikPak presence if a crash occurred between upload/cleanup and the final DB commit.

---

## 4. Phase 3 — Temporary EC2 Disk Safeguards & Data-Loss Risk Analysis

Implemented in [`recording.s3Staging.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.s3Staging.js) (`EphemeralRecordingStagingStore`) and surfaced in [`recording.health.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.health.js):

- **Encrypted Ephemeral Storage Only:** Only AES-256-GCM encrypted `.webm.enc` payloads are written to `RECORDING_EPHEMERAL_DIR` (required in production; fails closed with `EPHEMERAL_STAGING_DIR_MISSING` if unset). Local disk is strictly temporary processing storage, marked `bucket = "ec2-ephemeral"`.
- **Real Free-Disk Monitoring (`fs.promises.statfs`) & Disk-Pressure Protection:**
  - Enforces `RECORDING_EPHEMERAL_MIN_FREE_BYTES` (default `1 GiB` floor) and `RECORDING_EPHEMERAL_MAX_BYTES` (default `5 GiB` cap), with warning alerts at `RECORDING_EPHEMERAL_WARN_BYTES` (`2 GiB`).
  - When free disk drops below the floor or projected staged bytes exceed the cap, `putStagedSegment()` throws `EPHEMERAL_DISK_PRESSURE`, raises a `CRITICAL` health alert, and pauses new staging **without ever deleting or overwriting unarchived segments**. *(Observed live during testing on this workstation when `C:` had ~51 MB free.)*
- **Verified-Only Cleanup:** `deleteStagedSegment()` rejects any deletion attempt unless `verifiedArchived === true && Boolean(pikpakVerifiedAt)`.
- **EC2 Termination / Ephemeral Disk Loss & Maximum Recoverable Gap (Data-Loss Risk Disclosure):**
  - **Worker Process Crash (EC2 disk intact):** `0` completed segments lost; `runStartupRecovery()` resumes pending jobs from RDS + EC2 ephemeral disk. Only the currently encoding in-memory segment (up to `1` segment window, `60–120 seconds`) may be interrupted.
  - **EC2 Instance Termination or Unrecoverable Ephemeral Disk Loss:** Because AWS S3 fallback is prohibited by architecture policy, **any segment already marked `ARCHIVED` (`pikpak_verified_at IS NOT NULL`) is permanently safe in PikPak**, whereas **the in-flight encoding segment (`60–120s`) plus any unarchived backlog still sitting exclusively on the lost EC2 ephemeral volume cannot be recovered and will be permanently lost**. During a PikPak outage of duration $T_{\text{outage}}$, the unrecoverable data-loss window upon simultaneous EC2 disk loss equals $T_{\text{outage}} + T_{\text{segment}}$. To minimize this risk in production, use an encrypted persistent EBS volume (with `DeleteOnTermination=false` during exam windows) or high-availability upload monitoring with immediate operator alerting if `queueDepth` grows.

---

## 5. Phase 4 — Database & Migration `033` RLS Verification

- [`backend/sql/032_exam_recordings.sql`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/sql/032_exam_recordings.sql) and [`backend/sql/033_exam_recording_rls_option_a.sql`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/sql/033_exam_recording_rls_option_a.sql) were preserved **completely unchanged**.
- All Option A security invariants remain intact: dedicated `gtst_recording_service` role/pool (`NOBYPASSRLS`), student-only read isolation on `gtst_app_user`, live `admin_users` verification via `gtst_is_verified_admin()`, worker ownership & recovery bounds, append-only `recording_audit_logs`, and transaction-scoped `AsyncLocalStorage` actor clearing (`clearDbActorLocals`).
- Prior PG17 (`127.0.0.1:15432`, `NOBYPASSRLS`) verification on this unchanged migration/RLS code passed `recordingRls.test.js` (`2/2`), migration/rollback `001`–`033`, and `postgres.concurrency.test.js` (`13/13`). In the post-S3-removal regression run (without `TEST_DATABASE_URL`), `recordingRls.test.js` passed its non-DB assertions (`1 passed, 0 failed, 1 skipped`).

---

## 6. Phase 5 — Regression & Staging Verification Results

### 6.1 Passed Suites (Post S3-Removal)

| Suite / Check | Result | Exit Code |
|---|---|---|
| `node backend/scripts/verifyPikpakUploadCapability.cjs` | **`PIKPAK_UPLOAD_BLOCKED`** (expected without credentials; fails closed safely) | `2` |
| Static S3 SDK scan across `backend/src/modules/recording/` | `ZERO_S3_SDK_REFS_IN_RECORDING_MODULE` | `0` |
| Secret & workspace hygiene scan | `NO_HARDCODED_SECRET_MATCHES`, `TMP_LEFTOVERS=0` | `0` |
| `backend`: `node --test test/recordingSystem.test.js` | **5 passed, 0 failed, 0 skipped** (zero-S3, disk-pressure protection, 10-point WebDAV harness) | `0` |
| `backend`: `node --max-old-space-size=512 --test --test-concurrency=1 test/*.test.cjs` | **9 passed, 0 failed, 0 skipped** | `0` |
| `backend`: 14 sequential non-WASM `test/*.test.js` files (`attemptIntegrity` 17, `deployment` 6, `failover` 4, `invigilationLoadAndSync` 2, `liveInvigilation` 11, `loginCase` 9, `multiShardMasterValidation` 4, `phase1_regression` 9, `proctoringControls` 4, `recordingRls` 1/1 skip, `recordingSystem` 5, `resetStudentAttempt` 2, `security` 14, `sessions` 23) | **111 passed, 0 failed, 1 skipped** (`14/14` files) | `0` |
| `admin-frontend` (unmodified since verified build): `typecheck`, `lint`, `build` (`RAYON_NUM_THREADS=1`) | **PASS** (`0` type/lint errors; bundle built in `4.54s`) | `0` |
| Root student frontend (unmodified since verified run): `npm test`, `lint`, `build` | **49/49 PASS**, `0` lint errors, build **PASS** | `0` |

### 6.2 Blocked / Unexecuted Staging Verifications

| Required Staging Check | Status | Blocking Cause |
|---|---|---|
| Live PikPak 10-point upload/download/SHA-256/quota/delete spike | **`PIKPAK_UPLOAD_BLOCKED`** | Approved PikPak test credentials (`PIKPAK_WEBDAV_URL`, `PIKPAK_WEBDAV_USERNAME`, `PIKPAK_WEBDAV_PASSWORD`) not configured in environment; write support on official PikPak WebDAV is unverified. |
| PGlite WASM backend suites (`migrations`, `multiShardIntegration`, `rdsExamRepository`, `realMigrations`) | **BLOCKED (host memory)** | Workstation virtual commit exhaustion (`~513–616 MB` free commit, `C:` `~0.05–0.07 GB` free) causes `RangeError: WebAssembly.Memory(): could not allocate memory`. |
| Real-browser E2E (`cloudflare-sfu-browser-e2e.mjs`, `recording-live-browser-e2e.mjs`) | **BLOCKED (host memory)** | Workstation commit exhaustion causes Chrome/V8 OOM (`Fatal process out of memory: Zone` / CDP timeout). |
| Full `REC_SOAK_MINUTES=60.5` continuous soak with live PikPak archival | **NOT EXECUTED / BLOCKED** | Requires live writable PikPak destination + dedicated `ap-south-1` staging EC2 host (>= 4 GB free RAM/commit, >= 3 GB free disk). |

---

## 7. Changed & Added Files (PikPak-Only Remediation)

- [`backend/src/modules/recording/recording.s3Staging.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.s3Staging.js) — Removed `@aws-sdk/client-s3`; enforced `RECORDING_S3_DISABLED`; implemented `EphemeralRecordingStagingStore` with `ap-south-1` default, `statfs` disk monitoring, `EPHEMERAL_DISK_PRESSURE` protection, and verified-only cleanup.
- [`backend/src/modules/recording/recording.pikpak.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.pikpak.js) — Added `headRemoteObject`, `probeStorageQuota`, `deleteRemoteObject`, and idempotent duplicate detection (`checkDuplicateBeforePut`) in `uploadEncryptedSegment`.
- [`backend/src/modules/recording/recording.crypto.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.crypto.js) — Updated default KMS region to `ap-south-1`.
- [`backend/src/modules/recording/recording.health.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.health.js), [`recording.queue.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.queue.js), [`recording.worker.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.worker.js), [`recording.service.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/modules/recording/recording.service.js), [`server.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/src/server.js) — Replaced S3 staging references/alerts with EC2 ephemeral staging + `EPHEMERAL_DISK_PRESSURE` & `RECORDING_S3_DISABLED` fail-fast handling.
- [`backend/scripts/verifyPikpakUploadCapability.cjs`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/scripts/verifyPikpakUploadCapability.cjs) — Added standalone 10-point Phase 1 PikPak WebDAV capability verifier.
- [`backend/test/recordingSystem.test.js`](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20(2)/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/backend/test/recordingSystem.test.js) — Added automated assertions for zero-S3 enforcement, disk-pressure protection, verified-only cleanup, and 10-point WebDAV capability + read-only rejection.

---

## 8. Final Verdict & Unblock Requirements

**Final Status:** **`STAGING_BLOCKED`** (`PIKPAK_UPLOAD_BLOCKED`)

To advance to `STAGING_VERIFIED`:
1. Provision approved PikPak WebDAV test credentials in an `ap-south-1` staging EC2 environment (never in Git or chat) and run `node backend/scripts/verifyPikpakUploadCapability.cjs` until all 10 checks pass (`PIKPAK_UPLOAD_VERIFIED`). If PikPak's WebDAV endpoint is read-only (`403`/`405`/`501`), an approved writable storage endpoint must be confirmed before proceeding (without substituting AWS S3).
2. Run the full regression suite (including PG17 `recordingRls.test.js`, `postgres.concurrency.test.js`, PGlite suites, `cloudflare-sfu-browser-e2e.mjs`, and `recording-live-browser-e2e.mjs`) on a staging host with >= 4 GB free RAM/commit and >= 3 GB free disk.
3. Complete a full `60.5`-minute continuous staging soak confirming camera and screen recordings reach PikPak, download cleanly, and pass SHA-256 verification.
