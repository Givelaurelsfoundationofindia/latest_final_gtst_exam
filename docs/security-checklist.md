# GTST+ Hybrid Security Checklist

## 1. AWS RDS PostgreSQL (`database-1`)
- [x] **Disable Public Access**: Verified `database-1.crugccm26jpp.ap-south-1.rds.amazonaws.com` resolves strictly to private VPC IP `172.31.30.206` via `8.8.8.8`.
- [ ] **Verify RDS Security Group Cleanup**: Confirm only EC2 connector SG `sg-0150aa1a9fbb3e0ed` (`ec2-rds-1`) is permitted inbound on `TCP 5432` and all legacy external `/32` developer rules are removed in AWS Console.
- [x] **Least-Privilege App User**: Applied [`backend/sql/rds_app_role.sql`](../backend/sql/rds_app_role.sql) with 20 explicit `gtst_app_user_all` RLS policies (`ddlDenied: true`, `rolsuper: false`, `rolbypassrls: false`, `rolconnlimit: 60`); EC2 `.env` runs exclusively as `RDS_USER=gtst_app_user`.
- [x] **Enforce TLS**: `backend/src/config/rds.js` rejects `RDS_SSL=false` in production and verified `TLSv1.3` (`TLS_AES_256_GCM_SHA384`, `rejectUnauthorized: true`) against [`backend/certs/global-bundle.pem`](../backend/certs/global-bundle.pem).
- [ ] **Rotate `Examportal` Master Password & Verify Backups/KMS**: Because the `Examportal` DBA password was shared during migration setup (and EC2 runtime uses separate `gtst_app_user` credentials), rotate `Examportal`'s master password in AWS RDS Console and confirm 7-day automated backups & KMS storage encryption.

## 2. EC2 Host & Edge Security (`13.235.49.247` / `i-0166ad5ddfd2426d9`)
- [ ] **Restrict SSH (`22`)**: In `sg-0396f3ffee44de08a` (`launch-wizard-1`), verify `SSH (22)` is restricted strictly to your operator `/32` IP (never `0.0.0.0/0`).
- [x] **Firewall / Ports**: Verified `80` and `443` open publicly, and Express port `5000` returns `TIMEOUT` externally.
- [x] **HTTPS & Security Headers**: Let's Encrypt TLS (`13.235.49.247.sslip.io`), HTTP `301` redirect, HSTS, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy` active in [`deploy/nginx/gtst.conf`](../deploy/nginx/gtst.conf).

## 3. Application & Supabase Hardening
- [x] **Fresh Staging App Secrets**: Generated fresh random 48-byte hex `STUDENT_JWT_SECRET` & `ADMIN_JWT_SECRET` and 24-byte hex `gtst_app_user` password in EC2 `backend/.env` (`chmod 600`).
- [x] **Zero Secrets in Frontend**: Verified `0` service-role keys, Postgres credentials, or legacy Render/EC2 URLs in built `dist/` and `admin-frontend/dist/` bundles.
- [x] **Application-Level Authorization (RLS Replacement)**: Backend enforces `studentAuth` (JWT + `student_login_sessions` DB lease + `session.candidate_id` ownership check) and `adminJwtAuth` (`admin_users.is_active` + separate `ADMIN_JWT_SECRET`) on every protected route.
- [x] **Strict Parameterized SQL**: `rdsExamRepository.js` validates tables against a static allowlist (`TABLE_SCHEMA`), validates identifiers via `IDENTIFIER_RE`, and binds all filter/mutation inputs as SQL `$1..$N` parameters.
- [x] **No Silent Fallback**: Failed RDS queries/writes return explicit `503`/`500` errors without failing over silently to Exam Supabase.

## 4. Phase A & Phase B Proctoring, LiveKit & Socket.IO Hardening
- [x] **Server-Side Risk & Policy Enforcement**: `riskScoring.service.js` ignores any client-supplied score payloads, validates policy weights within `0..50`, and enforces `autoDisqualify = false` (no single event ever auto-terminates a student).
- [x] **Protected Admin Interventions & Immutable Audit**: Warn, Pause, Resume, Force Submit, and Terminate require `adminJwtAuth`, mandatory non-empty reasons, transactional `FOR UPDATE` RPC checks (`admin_*_exam_session`), and write to both `proctoring_actions` and `admin_audit_logs`.
- [x] **Authenticated Socket.IO Namespace (`/proctoring`)**: Handshakes validate `ADMIN_JWT_SECRET` + `admin_users.is_active` for admins and `STUDENT_JWT_SECRET` + `assert_exam_login_session` for students; non-admin `admin:watch_exam` commands are rejected (`Forbidden`).
- [x] **LiveKit Secret Isolation & Metadata-Only Evidence**: `LIVEKIT_API_SECRET` remains strictly server-side (`livekit.js`), admin viewer tokens deny screen publishing, and PostgreSQL stores metadata/bucket paths only (`proctoring_evidence`, `proctoring_screen_share_sessions`) without raw video binaries.

