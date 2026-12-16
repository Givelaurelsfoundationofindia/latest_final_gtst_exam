# GTST+ Production Cutover Plan (Stage 10)

> Strictly gated behind **Phase D** (passing tests), **Phase E** (verified EC2 staging + load results), and **Phase F** (explicit user sign-off).

## 1. Pre-Cutover Checklist
- [x] Fresh Supabase -> RDS delta verified via dry-run (`GTST26100444` identified cleanly alongside staging submission `GTST26100337`).
- [x] Backend suite passing with bounded worker concurrency (`node --test --test-concurrency=2 test/*.test.js`: `103 passed, 0 failed, 13 skipped`), student tests (`44/44`), linters (`0 errors`), typecheck (`0`), and production Vite builds (`docs/test-results.md`).
- [x] Staged concurrency load benchmarks recorded and accepted (`docs/load-test-results.md`: `0.00%` error across `100`–`1,000` simulated users on EC2 + AWS RDS).
- [x] AWS RDS `Publicly accessible = No` (resolves to `172.31.30.206`) and `gtst_app_user` active with 20 scoped RLS policies; confirm legacy external `/32` SG rules removed and `Examportal` password rotated in AWS Console.
- [x] Retained Registration Supabase (`dxhhoadmmczmjxasgacu`) & Storage buckets (`udyuqjhriadbdzehzvvp`) verified untouched and accessible from EC2 backend.
- [x] Nginx + HTTPS TLS certificate valid on EC2 (`https://13.235.49.247.sslip.io`).
- [x] Reverse-reconciliation script ([`reconcileRdsToSupabase.cjs`](../backend/scripts/reconcileRdsToSupabase.cjs)) prepared; Render backend & Vercel frontends remain warm as standby fallback until post-cutover soak completes.

## 2. Cutover Execution Summary (Completed on `2026-11-11` / `18:30Z`)
1. Verified source Supabase (`udyuqjhriadbdzehzvvp`) write quiescence across two consecutive 20-table scans (`SUPABASE_QUIESCENCE_VERIFIED=true`).
2. Executed transactional additive merge into AWS RDS `gtst_plus_snapshot` as `gtst_app_user` (`+1` candidate `GTST26100444` across `exam_candidates`, `student_login_sessions`, `student_presence`) while preserving staging test submission `GTST26100337` (`+1` preflight, `+1` session, `+11` questions/answers, `+1` screenshot).
3. Post-apply verification: **`missingFromRds: 0`**, **`mismatchedOnRds: 0`** across all **20 tables**; `attempt_consistency_audit.sql` returned `0` violations across `14/15` checks (`submitted_candidate_presence_not_completed: 2` pre-existing historical rows copied identically from Supabase).
4. Live HTTPS smoke checks verified (`200 OK`, HSTS, `driver: "rds"`, `latencyMs: 3`). Render and Vercel remain warm as standby rollback targets.

