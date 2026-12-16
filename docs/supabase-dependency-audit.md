# GTST+ Supabase Dependency Audit

## 1. Frontend Dependency Check
- Scanned `src/` (Student Portal) and `admin-frontend/src/` (Admin Console):
  - **`@supabase/supabase-js` imports**: `0`
  - **`supabase.auth.*` calls**: `0`
  - Both frontends communicate strictly with the Express REST API over HTTPS (`src/components/utils/api.js` and `admin-frontend/src/services/apiClient.js`).

## 2. Backend Supabase Usage Audit
| File | Client Used | Operations |
|---|---|---|
| `backend/src/config/registrationSupabase.js` -> `config/supabase.js` | `registrationSupabase` (`dxhhoadmmczmjxasgacu`) | Delegates `from("registrations").select(...)` in `auth.controller.js`, `admin.controller.js`, `liveInvigilation.controller.js`. Strictly read-only. |
| `backend/src/config/examSupabase.js` -> `rdsExamRepository.js` | `examSupabase` (`EXAM_DB_DRIVER=rds` -> AWS RDS; `.storage` -> `supabaseServiceRepository.js`) | SQL queries & 11 `.rpc()` calls across all controllers/utils go to AWS RDS PostgreSQL when `EXAM_DB_DRIVER=rds`. |
| `backend/src/controllers/branding.controller.js` | `examSupabase.storage.from("exam-branding")` | `upload`, `remove`, `getPublicUrl` (retained Supabase public bucket) |
| `backend/src/controllers/mockVideo.controller.js` | `examSupabase.storage.from("mock-videos")` | `upload`, `remove`, `getPublicUrl` (retained Supabase public bucket) |
| `backend/src/controllers/screenshot.controller.js` | `examSupabase.storage.from("system-check-screenshots")` | `upload`, `download` (retained Supabase private bucket streamed through `GET /api/admin/system-check-screenshots/:id/image`) |
| `backend/src/controllers/admin.controller.js` | `examSupabase.storage.from("system-check-screenshots")` | `remove(data.screenshotPaths)` during `deleteExam` cleanup |

## 3. Supabase Auth (`auth.users`) Finding
- **Finding**: No code calls `supabase.auth.signInWithPassword`, `signUp`, `getUser`, or `resetPasswordForEmail`.
- Student verification matches 12-digit Aadhaar + Date of Birth against `registrationSupabase.from("registrations")`, issues a backend-signed HS256 JWT (`STUDENT_JWT_SECRET`), and binds it to `public.student_login_sessions`.
- Admin verification checks `public.admin_users.password_hash` via `bcrypt.compare` and issues a separate backend-signed HS256 JWT (`ADMIN_JWT_SECRET`).

