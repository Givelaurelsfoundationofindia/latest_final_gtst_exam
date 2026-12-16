# GTST+ AWS RDS Migration & Reconciliation Report

## 1. Initial One-Time Baseline Snapshot (`gtst_plus_snapshot`)
- **Source Project**: Exam Supabase (`udyuqjhriadbdzehzvvp`, PostgreSQL `17.6`)
- **Extraction Mode**: `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY; BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;` (`transaction_read_only = on`)
- **Baseline Consistency Timestamp (UTC)**: `2026-11-11T11:43:59.331Z`
- **Target AWS RDS Instance**: `database-1.crugccm26jpp.ap-south-1.rds.amazonaws.com:5432` (PostgreSQL `18.3`, database `gtst_plus_snapshot`)
- **Baseline Integrity Verified**:
  - **20 / 20 Public Tables**, **192 / 192 Columns**
  - **14,168 / 14,168 Rows** matched
  - **77 / 77 Constraints** (20 PK, 29 FK columns, 16 Unique, 12 Check)
  - **55 / 55 Indexes**
  - **18 / 18 Application Functions**, **1 / 1 Trigger** (`exam_sessions_status_guard`)
  - **20 / 20 Deterministic SHA-256 Checksums** matched (after normalizing IST/UTC date literal `'2026-10-11'` on `public.exams`)

## 2. Pre-Cutover Delta Reconciliation (Stage 3 — Pending Phase F Approval)
Because production Supabase continues serving active traffic after `2026-11-11T11:43:59.331Z`, `gtst_plus_snapshot` **must not** be treated as current until delta reconciliation runs immediately prior to cutover:

- **Tooling**: [`backend/scripts/reconcileSupabaseToRds.cjs`](../backend/scripts/reconcileSupabaseToRds.cjs)
- **Dry-Run Diff Inspection (Zero Writes)**:
  ```bash
  node backend/scripts/reconcileSupabaseToRds.cjs
  ```
- **Approved Cutover Apply**:
  ```bash
  node backend/scripts/reconcileSupabaseToRds.cjs --apply
  ```
- **Post-Reconciliation Checks Required**:
  1. Confirm `checksumMatchAfter: true` on all 20 tables.
  2. Execute [`backend/sql/checks/attempt_consistency_audit.sql`](../backend/sql/checks/attempt_consistency_audit.sql) against AWS RDS and confirm all audit counts `= 0`.

