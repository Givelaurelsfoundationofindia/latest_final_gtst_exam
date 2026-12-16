# GTST+ Automated Test Results (Stage 9 — Phase D)

## 1. Local Code Verification Summary
- **Backend Automated Suite (`backend/`: `npm test`)**:
  - Result: **`103 passed`**, **`0 failed`**, **`13 skipped`** (total `1..116` tests, duration `54,941.42 ms`).
  - Skipped cases (`ok 48` through `ok 60` in `test/postgres.concurrency.test.js`): skipped when `TEST_DATABASE_URL` is unset (`1. Answer vs answer`, `2a/2b/2c Answer vs expiry / slow lock`, `3a/3b/3c Submit vs proctoring block`, `4. Login vs login`, `5. Two-device access`, `6. Submit vs submit`, `7a/7b Answer vs submit`, `8. Start vs start`).
  - RDS & Hybrid Suite Coverage: [`backend/test/rdsExamRepository.test.js`](../backend/test/rdsExamRepository.test.js) (`ok 61`, `ok 62`, `ok 63`) verified RDS TLS/`verify-full` & config parsing (`rds.js`), schema-allowlisted parameterized queries, nested FK joins, RPC execution, retained Supabase Storage wrapper, no-silent-fallback behavior on outage, Aadhaar+DOB login -> RDS candidate/session flow, `clientSeq` stale-draft protection, `clientMutationId` idempotent retry & `409 MUTATION_CONFLICT` guard, scoring, role boundaries, and `/api/ready` (`503` on outage, `200` on recovery).
- **Student Frontend (`/`: `npm test`, `npm run lint`, Production Vite Build)**:
  - Unit tests (`npm test`): **`44 / 44` passed**, **`0 failed`**, `0 skipped` (`7,813.28 ms`).
  - Linter (`npm run lint` / `oxlint`): **`0 errors`**, `8 warnings` (`866ms` across `166` files).
  - Production build (`VITE_SAME_ORIGIN_API=true VITE_BACKUP_API_URL=NONE npm run build`): built in `1.71s` (`dist/index.html` `0.71 kB`, `dist/assets/index-B1F6UnNC.js` `903.55 kB`, `vision_bundle-DnwAAii_.js` `153.21 kB`, `index-DQuumWWG.css` `48.56 kB`).
  - Bundle security audit (`7` built files): `0` secret matches, `0` hardcoded legacy Render (`gtst-exam-test.onrender.com`) or old EC2 (`3.107.103.14`) API URLs.
- **Admin Frontend (`admin-frontend/`: `tsc --noEmit`, `npm run lint`, Production Vite Build)**:
  - TypeScript typecheck (`tsc --noEmit`): exited `0`.
  - Linter (`npm run lint` / `oxlint`): **`0 errors`**, `15 warnings` (`333ms` across `43` files).
  - Production build (`VITE_BASE_PATH=/admin/`): built in `7.30s` (`dist/index.html` `0.48 kB`, `dist/assets/index-yjFYtK5X.js` `932.79 kB`, `dist/assets/index-BCqNx4bU.css` `37.89 kB`); verified `admin-frontend/dist/index.html` references `/admin/assets/index-yjFYtK5X.js`.
  - Bundle security audit (`3` built files): `0` secret matches, `0` legacy API URLs.

## 2. Live AWS Staging Verification (Phase E — `https://13.235.49.247.sslip.io`)
- **Deployed Infrastructure (`i-0166ad5ddfd2426d9`, `GTST+-Mock-2`, `m7i-flex.large`, Ubuntu 26.04)**:
  - Nginx `1.28.3` with valid Let's Encrypt TLS certificate (expires `2027-02-09`, `certbot.timer` enabled) + HTTP `301` → HTTPS redirect + HSTS/`nosniff`/`DENY` headers across static & API routes.
  - PM2 `gtst-backend` (`systemd` persistence enabled, `pm2-logrotate` enabled) with CORS locked to `https://13.235.49.247.sslip.io` (`403` on untrusted Origin) and port `5000` blocked externally (`TIMEOUT`).
  - AWS RDS `database-1.crugccm26jpp.ap-south-1.rds.amazonaws.com` verified resolving strictly to private VPC IP `172.31.30.206` over public DNS (`8.8.8.8`), connected via `gtst_app_user` (`TLSv1.3`, `verify-full`, `ddlDenied: true`, `20` RLS policies active).
- **Verified HTTPS Staging Endpoints**:
  - `GET /` → `200 OK` (`/assets/index-B1F6UnNC.js`)
  - `GET /admin/` & `/admin/dashboard` → `200 OK` (`/admin/assets/index-yjFYtK5X.js`)
  - `GET /mediapipe/wasm/vision_wasm_internal.wasm` → `200 OK` (`application/wasm`, `11,756,954` bytes)
  - `GET /api/health` → `200 OK`
  - `GET /api/ready` → `200 OK` (`driver: "rds"`, `ok: true`, `latencyMs: 1–2 ms`)
  - `GET /api/exam/branding` → `200 OK` (`"GTST+ MOCK EXAM 2"`, Supabase Storage logo `HEAD 200 image/png`)
- **Stage 9 Real AWS EC2 + RDS Concurrency Load Benchmark**: See [`docs/load-test-results.md`](./load-test-results.md) (`0.00%` error across `100`, `250`, `500`, `750`, and `1,000` virtual students; `0` violations across `15` consistency checks).
- **Remaining Deferred Verification**:
  - `npm run test:postgres` (`postgres.concurrency.test.js` `13` lock-contention tests, intentionally localhost-guarded) remains skipped locally when `TEST_DATABASE_URL` is unset.
  - Interactive browser UI / camera-mic System Check verification should be performed on `https://13.235.49.247.sslip.io/` (Chrome DevTools remote debugging was unavailable on the local workstation).

