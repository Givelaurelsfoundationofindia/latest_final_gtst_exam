# GTST+ Hybrid AWS Architecture

## 1. Architecture Overview

GTST+ operates a **Hybrid AWS + Retained Supabase** architecture engineered to isolate transactional exam workloads onto **AWS RDS PostgreSQL** inside a private VPC while keeping existing candidate registration verification and media storage intact on Supabase:

```text
  Student Portal (React 19 + Vite 8, SPA at /)
  Admin Console  (React 19 + Vite 8, SPA at /admin/)
         │
         ▼  HTTPS (TLS 1.2/1.3, Gzip/WASM, Security Headers)
  Nginx Reverse Proxy on EC2 (13.235.49.247, Port 80 -> 443)
         │  /api/* -> http://127.0.0.1:5000
         ▼
  Node.js / Express 5 Backend (PM2, PORT=5000, TRUST_PROXY=1)
         │
         ├──► AWS RDS PostgreSQL 18.3 (Private VPC 172.31.30.206:5432)
         │      DB: gtst_plus_snapshot | Role: gtst_app_user | TLS verify-full
         │      backend/src/config/rds.js + database/rdsExamRepository.js
         │      (All 20 exam/admin tables, 77 constraints, 55 indexes, 18 RPCs, 1 trigger)
         │
         └──► Retained Supabase Services (backend/src/config/supabase.js + supabaseServiceRepository.js)
                ├─ Registration DB (dxhhoadmmczmjxasgacu): Read-only Aadhaar + DOB lookup
                └─ Storage Buckets (udyuqjhriadbdzehzvvp): exam-branding, mock-videos, system-check-screenshots
```

## 2. Core Design Decisions

1. **Zero Frontend Database Exposure**: Neither `src/` nor `admin-frontend/src/` imports `@supabase/supabase-js` or `pg`. All browser traffic traverses `/api/*` using same-origin HTTPS when deployed behind Nginx (`VITE_SAME_ORIGIN_API=true`).
2. **Backend Database Abstraction**:
   - [`backend/src/config/rds.js`](../backend/src/config/rds.js) manages a bounded `pg.Pool` (`max=20` default), TLS verification against [`backend/certs/global-bundle.pem`](../backend/certs/global-bundle.pem), `statement_timeout=15000ms`, `query_timeout=15000ms`, and graceful `SIGTERM`/`SIGINT` connection draining.
   - [`backend/src/database/rdsExamRepository.js`](../backend/src/database/rdsExamRepository.js) implements a parameterized, table-allowlisted PostgREST/RPC/transaction engine (`EXAM_DB_DRIVER=rds`) with **zero silent fallback** to Supabase on failed exam queries or writes.
   - [`backend/src/database/supabaseServiceRepository.js`](../backend/src/database/supabaseServiceRepository.js) encapsulates retained `registrationSupabase` lookups and Supabase Storage operations.
3. **Authentication Reality**: GTST+ does not use Supabase GoTrue (`auth.users`). Students authenticate via Aadhaar + DOB lookup against `registrationSupabase` (`public.registrations`) paired with custom `HS256` JWTs (`STUDENT_JWT_SECRET`) and RDS `student_login_sessions` device leases. Admins authenticate via `bcrypt` password verification against `public.admin_users` paired with `ADMIN_JWT_SECRET`.
4. **Live Invigilation Flag**: Controlled by `LIVE_INVIGILATION_ENABLED=false` during initial hybrid migration; `024_live_invigilation.sql` is deferred until explicitly approved.

