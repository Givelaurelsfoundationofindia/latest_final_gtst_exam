# GTST+ Rollback Plan (With Reverse Reconciliation)

## 1. Critical Rule — Never Lose RDS Exam Writes
If traffic has already been served by **AWS RDS (`gtst_plus_snapshot`)** and an incident forces rollback to Supabase + Render/Vercel, **never blindly redirect traffic back to stale Supabase data**. Any sessions, answers, preflight records, or proctoring events committed to RDS after cutover must be preserved first.

## 2. Controlled Reverse-Reconciliation Rollback Procedure

### Step 1: Freeze New Writes on EC2
```bash
pm2 stop gtst-backend
```
*(Or switch Nginx `/api/` to maintenance `503` response while keeping EC2 inspectable.)*

### Step 2: Export & Reconcile Post-Cutover Writes (RDS -> Exam Supabase)
Use [`backend/scripts/reconcileRdsToSupabase.cjs`](../backend/scripts/reconcileRdsToSupabase.cjs):
1. Run dry-run first (strictly read-only on RDS) to inspect exact inserts/updates made on RDS:
   ```bash
   node backend/scripts/reconcileRdsToSupabase.cjs
   ```
2. Apply idempotent FK-ordered upserts back into Exam Supabase:
   ```bash
   node backend/scripts/reconcileRdsToSupabase.cjs --apply
   ```
3. Verify `checksumMatchAfter: true` on all 20 tables and run [`backend/sql/checks/attempt_consistency_audit.sql`](../backend/sql/checks/attempt_consistency_audit.sql) against Exam Supabase (`0` anomalies).

### Step 3: Redirect Traffic Back to Warm Standby (Render / Vercel)
- Restore DNS / proxy routing back to Vercel frontends + Render backend (`EXAM_DB_DRIVER=supabase`, unchanged throughout cutover).
- Verify `GET https://gtst-exam-test.onrender.com/api/health` returns `200`, student login/resume works cleanly, and previously submitted RDS attempts are visible in Admin Console.
- Preserve AWS RDS `gtst_plus_snapshot` untouched for post-incident root-cause inspection.

## 3. Feature-Scoped Rollback for Phase A / Phase B Proctoring Releases
1. **Disable LiveKit & Screen Sharing Instantly (No Code Deploy)**: Set `LIVE_INVIGILATION_ENABLED=false` in EC2 `backend/.env` and run `pm2 restart gtst-backend --update-env`. Student exams keep operating normally with camera/screen live streaming hidden behind `enabled: false`.
2. **Revert Code Bundle Without Destroying Exam Data**: Migrations `024_live_invigilation.sql`, `025_live_screen_sharing.sql`, and `026_proctoring_controls_and_risk.sql` are purely additive (with `PAUSED`/`TERMINATED` stored only on intervened rows and `risk_score` defaulting to `0`). If an app bundle rollback on EC2 is needed, check out the previous verified release commit on EC2, rebuild `dist/` + `admin-frontend/dist/`, restart `gtst-backend`, and leave additive tables/columns intact.
3. **Never drop `024`/`025`/`026` tables during a live exam**: Dropping tables while proctoring events are arriving causes telemetry/history loss; only pause/disable via env/service release first and run [`attempt_consistency_audit.sql`](../backend/sql/checks/attempt_consistency_audit.sql) afterward.

