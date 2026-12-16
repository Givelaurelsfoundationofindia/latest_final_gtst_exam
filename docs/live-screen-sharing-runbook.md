# GTST+ LiveKit Screen Sharing — Deployment & Rollback Runbook (Phase A)

## Summary of Changes

Phase A extends GTST+'s existing LiveKit live camera invigilation (`Track.Source.Camera` inside `gtst_invig_<exam>_c<class>_<slot>_s<shard>`) to support explicit student-initiated screen sharing (`Track.Source.ScreenShare`) without creating duplicate rooms, rebuilding token flows, or modifying exam answer submission paths.

### Modified / Added Files

- **Database & Roles**
  - `backend/sql/025_live_screen_sharing.sql` — Additive migration extending `live_proctoring_sessions` (`screen_share_status`, `screen_share_started_at`, `screen_share_ended_at`, `screen_share_interruptions`, `connection_quality`, `device_info`, `browser_info`), `live_proctoring_permissions` (`screen_share_permission`), expanding `live_proctoring_events.event_type` CHECK constraint (`SCREEN_SHARE_STARTED`, `SCREEN_SHARE_STOPPED`, `SCREEN_SHARE_DENIED`, `SCREEN_SHARE_UNAVAILABLE`, `SCREEN_SHARE_INTERRUPTED`, `CONNECTION_QUALITY_DEGRADED`, `ADMIN_VIEWED_SCREEN`), and adding `proctoring_screen_share_sessions`.
  - `backend/sql/rds_app_role.sql` — Grants DML and RLS `rds_app_user_all` permissions on all `024` `live_proctoring_*` tables plus `proctoring_screen_share_sessions`.
- **Backend**
  - `backend/src/utils/livekit.js` — `issueStudentVideoToken` allows `[TrackSource.CAMERA, TrackSource.SCREEN_SHARE]` while preserving `canSubscribe: false`.
  - `backend/src/controllers/liveInvigilation.controller.js` — Added `reportScreenShareEvent`, `auditAdminScreenView`, `applyScreenShareState`, `sanitizeClientMetadata`, `resolveWebhookTrackKind`, screen-share roster filters & stats, detail history, and LiveKit webhook `SCREEN_SHARE` vs `CAMERA` track routing.
  - `backend/src/routes/liveInvigilation.routes.js` — Added `POST /api/live-invigilation/screen-share/event` (`studentAuth`) and `POST /api/live-invigilation/screen-share/view-audit` (`adminJwtAuth`).
  - `backend/src/database/rdsExamRepository.js` — Registered `proctoring_screen_share_sessions` and `device_info`/`browser_info` JSONB metadata columns.
- **Student Exam Portal (`src/`)**
  - `src/utils/screenShareSupport.js` — Evaluates desktop browsers, Android browsers, and iOS browsers separately, normalizes `getDisplayMedia` errors (`DENIED`, `STOPPED`, `UNAVAILABLE`, `ERROR`), and maps LiveKit `ConnectionQuality`.
  - `src/services/liveInvigilationService.js` — Added `reportScreenShareEvent`.
  - `src/context/LiveInvigilationContext.jsx` — Reuses existing `videoRoomRef` (`Room`) with `localParticipant.setScreenShareEnabled(...)`, handles `LocalTrackPublished`/`LocalTrackUnpublished`, browser stop bar cancellation, `Reconnecting`/`Reconnected`/`Disconnected`, `ConnectionQualityChanged`, and teardown on exam finish.
  - `src/components/invigilation/LiveInvigilationOverlay.jsx` — Adds `Share My Screen` / `Screen Shared · Stop` control, desktop/mobile unavailability pill (`Screen N/A (Mobile)`), quality badge, and dismissible status feedback.
- **Admin Dashboard (`admin-frontend/`)**
  - `admin-frontend/src/services/liveInvigilation.js` — Added `auditAdminScreenView`.
  - `admin-frontend/src/newadmin/pages/LiveInvigilationPage.tsx` — Parameterized `RemoteVideoTile` by `trackSource` (`Track.Source.Camera` vs `Track.Source.ScreenShare`) with isolated ref-counts per track source on the shared participant connection; added Screen Share KPI cards, interruption alerts, Screen Share filter, multi-student grid mode (`Camera + Screen`, `Student Screens`, `Camera Only`), individual screen-viewing mode (`Camera + Screen`, `Screen Only`, `Camera Only`), live quality badge, and audited `POST /screen-share/view-audit` logging.
- **Documentation & Tests**
  - `docs/android-mediaprojection-spec.md` — Future Android app guide using `MediaProjection` + foreground service + `io.livekit:livekit-android`.
  - `backend/test/realMigrations.test.js`, `backend/test/liveInvigilation.test.js`, `test/liveInvigilationClient.test.js`, `test/live-screen-share-browser.mjs`.

## Pre-Rollout Checklist (AWS RDS & EC2)

1. **Apply Database Migrations in Order (AWS RDS PostgreSQL)**:
   - Verify whether `024_live_invigilation.sql` has already been applied (`SELECT to_regclass('public.live_proctoring_sessions')`).
   - If missing, apply `backend/sql/024_live_invigilation.sql` first.
   - Apply `backend/sql/025_live_screen_sharing.sql`.
   - Apply `backend/sql/rds_app_role.sql` (so the non-superuser app role can read/write the `024`/`025` tables cleanly under RLS).
2. **Configure LiveKit Environment Variables (EC2 `backend/.env`)**:
   - Set `LIVE_INVIGILATION_ENABLED=true`
   - Set `LIVEKIT_URL=wss://<your-livekit-host>`
   - Set `LIVEKIT_API_KEY=<key>`
   - Set `LIVEKIT_API_SECRET=<secret>` (server-only; never expose in Vite/React env files)
   - Configure LiveKit Cloud/Server webhook endpoint to `https://<your-domain>/api/live-invigilation/webhooks/livekit`.
3. **Build & Deploy Frontends + Backend**:
   - Student portal build (`dist/`) -> deploy to Nginx static web root.
   - Admin portal build (`admin-frontend/dist/`) -> deploy to Nginx `/admin/` static root.
   - Restart Node API service (`pm2 restart all --update-env`) and verify `GET /api/live-invigilation/config` returns `{"enabled":true,"configured":true}`.

## Rollback Procedure

1. **Instant Feature Kill-Switch (Zero Downtime)**:
   - Set `LIVE_INVIGILATION_ENABLED=false` in EC2 `backend/.env` and run `pm2 restart all --update-env`.
   - All live invigilation routes immediately return `503 LIVE_INVIGILATION_DISABLED`, while core student login, exam questions, answers, and violation proctoring remain completely unaffected.
2. **Code Rollback**:
   - Revert frontend builds (`dist/` and `admin-frontend/dist/`) and backend release tag to the previous commit, then restart PM2.
3. **Database Compatibility**:
   - `025_live_screen_sharing.sql` is purely additive (nullable/defaulted columns and an additive session history table with `ON DELETE SET NULL` / `ON DELETE CASCADE`). Older backend code continues working without dropping columns if code is rolled back.

