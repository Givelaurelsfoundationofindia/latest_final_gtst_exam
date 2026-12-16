# GTST+ Mobile App — Phase 0 Source Code Audit

**Repository Audited:** `GTST-EXAM-TEST-main` (Student Portal, Backend, Admin Frontend) & `GTST-Plus-Mobile-Starter`  
**Audit Date:** 2026-11-12  
**Status:** Phase 0 Complete — No existing website, backend, or admin files modified.

---

## 1. Repository Architecture Summary

| Workspace / Folder | Stack & Version | Role | Build / Test Commands |
|---|---|---|---|
| Root (`./src`, `./public`, `index.html`) | React `19.2.8`, Vite `8.2.0`, React Router `7.18.2`, `@mediapipe/tasks-vision` `1.0.1`, `livekit-client` `2.23.0`, `socket.io-client` `4.8.4` | Existing **Student Examination Website** (Single Source of Truth) | `npm run build`, `npm run lint` (`oxlint`), `npm test` (`node --test test/*.test.js`), `npm run dev` |
| `backend/` | Node.js `>=20` (CommonJS), Express `5.2.1`, `pg` `8.23.1`, `@supabase/supabase-js` `2.112.3`, `socket.io` `4.8.4`, `livekit-server-sdk` `2.19.3`, `jsonwebtoken` `9.0.3`, `multer` `2.2.0`, `helmet` `8.3.0` | Existing **Authoritative API & Realtime Server** (Hybrid AWS RDS PostgreSQL + Supabase Registration & Storage) | `npm start`, `npm test` (`node --test test/*.test.js`), `npm run check` |
| `admin-frontend/` | React `19.2.8`, TypeScript `7.0.2`, Vite `8.2.2`, Tailwind CSS `3.4.19`, `lucide-react` `1.64.0`, `livekit-client` `2.23.0`, `socket.io-client` `4.8.4` | Existing **Admin & Live Invigilation Dashboard** (`/admin/`) | `npm run build`, `npm run lint`, `npm run typecheck` |
| `GTST-Plus-Mobile-Starter/` (external reference dir) | Expo `~54.0.0`, React Native `0.81.5`, React `19.1.0`, TypeScript `~5.9.2`, `expo-camera`, `expo-secure-store`, `expo-dev-client` | Initial 6-screen prototype scaffold (`App.tsx`, `src/api.ts`, `src/types.ts`) | `npm run typecheck`, `npx expo prebuild` |

---

## 2. Student Website Routing & Guard Architecture (`src/App.jsx`)

All student routes are wrapped in:
`AppErrorBoundary` → `BrandingProvider` → `AuthProvider` → `SystemCheckProvider` → `ExamProvider` → `BrowserRouter` → `MonitoringProvider` → `LiveInvigilationProvider`.

| Route | Component | Route Guard(s) | Purpose |
|---|---|---|---|
| `/` | `Landing` | Public | Aadhaar (12 digits) + DOB (`YYYY-MM-DD`) student login |
| `/student-login` | `<Navigate to="/" replace />` | Public | Legacy alias redirect |
| `/student-confirm` | `StudentConfirmPage` | `ProtectedRoute` | Candidate identity verification before dashboard |
| `/dashboard` | `StudentDashboardPage` | `ProtectedRoute` | Dynamic exam info, 9 numbered instructions, agreement checkbox, Start/View Completion |
| `/system-check` | `SystemCheckPage` | `ProtectedRoute` | Camera, Mic level (24 bars + sound detection), Fullscreen, MediaPipe Face Detection, Screen Share, 3s Check-in Photo Capture, Terms, `SecurityChecklistCard` |
| `/proctoring-rules` | `ExamProctoringRulesPage` | `ProtectedRoute` + `SystemCheckRoute` | Mandatory Exam Process Video (no seek/rate-change) + Admin-managed rules + Screen share gate |
| `/exam` | `ExamPage` (+ `ExamWaitingRoom`) | `ProtectedRoute` + `SystemCheckRoute` + `ProctoringRoute` | Sequential forward-only live exam, dual server-anchored timers, proctoring monitor, Socket.IO realtime controls, review/submit modals |
| `/summary` | `SummaryPage` | `ProtectedRoute` + `SystemCheckRoute` + `ProctoringRoute` | Section-wise Attempted/Unattempted/Progress table + final submission |
| `/success` | `SuccessPage` | `ProtectedRoute` | Submission confirmation + server verification + portal redirect |
| `/profile` | `ProfilePage` | `ProtectedRoute` | Student profile details + "View Result Status" entry |
| `/result` | `ResultPage` | `ProtectedRoute` | Published exam score & breakdown (`totalScore`, `maxScore`, `percentage`, `correctAnswers`, `wrongAnswers`, `unanswered`) |
| `*` | `<Navigate to="/" replace />` | Public | Catch-all redirect |

Global persistent overlays rendered across routes:
- `LiveCameraPreview`: keeps `SystemCheckContext.setExamFlowActive` true on `/system-check`, `/proctoring-rules`, `/exam`, `/summary`; stops camera on `/success`, `/result`; shows corner preview on `/proctoring-rules`, `/summary`, and `/exam` (while loading).
- `ExamSafety`: guards `/proctoring-rules`, `/exam`, `/summary` against camera/mic/fullscreen loss (plus `TAB_SWITCH`/`WINDOW_BLUR`/`FULLSCREEN_EXIT` on `/summary`).
- `MonitoringProvider`: renders pending monitoring events banner when offline events await flush.
- `LiveInvigilationOverlay`: renders privacy consent modal, status pill, screen-share toggle/status, unread badge + two-way invigilator chat drawer, and incoming/active two-way audio call UI.

---

## 3. Core Business Logic & Security Audit

### 3.1 Authentication & Single-Device Session Leases
- **Auth Method:** `POST /api/exam/auth/login` accepts `{ aadhaarNumber, dateOfBirth }` (`YYYY-MM-DD`).
- **Verification:** `backend/src/controllers/auth.controller.js` queries read-only Registration Supabase (`registrations` table) using `REGISTRATION_AADHAAR_COLUMN` and `REGISTRATION_DOB_COLUMN`. Payment status is **not** a gate.
- **Exam Identity:** Upserts `exam_candidates` keyed by `registration_id`.
- **Single-Device Lease:** `studentSessions.js` calls `acquire_student_login_session` RPC (`018_single_device_sessions.sql`). Sending an existing (even expired) `Authorization: Bearer <token>` on login lets the **same** device resume its lease; a different device receives `409 Conflict` (`code: "SESSION_ACTIVE"`).
- **Heartbeat & Token Renewal:** `AuthContext.jsx` calls `POST /api/exam/auth/heartbeat` every `30s` (and on online/visibility events). Backend rotates the `HS256` JWT when within 10 minutes of expiry (`4h` default). `401`/`409` ends local auth state; transient network errors do **not** log out an active student.
- **Logout:** `POST /api/exam/auth/logout` accepts even expired tokens and deletes the `student_login_sessions` row.

### 3.2 Multi-Cloud Failover & Networking (`src/components/utils/api.js`)
- Web client implements a **15-second AbortController timeout** per request and automatic failover between `PRIMARY_API_URL` and `BACKUP_API_URL` on network error or `502`/`504` responses, remembering the working `activeBaseUrl`.
- Backend CORS (`backend/src/server.js`) allows `!origin` requests (native mobile `fetch`/React Native requests typically omit `Origin`, which `corsOriginDelegate` explicitly permits via `if (!origin || ...)`).

### 3.3 Sequential Examination Engine (`ExamContext.jsx` & `017`/`019` SQL RPCs)
- **Server-Authoritative Question Sequence:** Questions are frozen per attempt in `exam_attempt_questions` on `start_exam_attempt`.
- **Forward-Only Delivery:** `GET /api/exam/current-question` returns **only** the single active question (never `correct_option`, never future questions). `POST /api/exam/navigation/question`, `PATCH /navigation/state`, `PATCH /navigation/answer` always return `403 SEQUENTIAL_EXAM`.
- **Navigation Metadata:** `GET /api/exam/navigation?sessionId=...` returns the question list without text/options (only `id`, `subjectId`, `subjectKey`, `subjectName`, `questionIndex`, `position`, `sequenceNumber`, `answer`, `answered`, `visited`, `locked`) for the left subject summary & read-only Review modal.
- **Authoritative Timers (`src/utils/examClock.js`):** Countdown uses `createCountdown(remainingSeconds, performance.now())` so changing device wall-clock time cannot extend exam/question time. Overall exam window (`examTiming.remainingSeconds`, `examEndAt`) and per-question (`remainingSeconds`, `questionDeadlineAt`) are tracked independently.
- **Idempotent Answer Saving & Draft Reconciliation:**
  - Selecting an option updates local state and enqueues `POST /api/exam/answers/draft` sequentially with monotonically increasing `clientSeq` (`draftQueue` + `pendingDraft` persisted in storage). Backend ignores out-of-order stale drafts (`clientSeq < committedSeq`).
  - Clicking **Next / Skip / Save & Submit** or timer reaching `0` calls `POST /api/exam/answers` with `clientMutationId` (UUID/unique ID per `(sessionId, questionId)`). Backend caches committed advance mutations for 30 min (`409 MUTATION_CONFLICT` if retried with different option, `idempotentReplay: true` if identical).
  - Submitting on the last question triggers `finalize_exam_attempt` inside `save_exam_answer` (`autoSubmitted: true`, `examComplete: true`).

### 3.4 Pre-Flight, Proctoring & Monitoring
- **Server-Enforced Preflight (`preflight.controller.js`):**
  1. `POST /api/exam/system-check/screenshot` (when `settings.photoCaptureEnabled === true`): multipart field `screenshot` (`image/jpeg` or `image/png`, `<= 5 MB`, magic-byte verified). Must exist and be fresh within `PREFLIGHT_MAX_AGE_MINUTES` (default `720`).
  2. `POST /api/exam/preflight/system-check`: validates `camera`, `microphone`, `fullscreen` (only if `fullscreenRequired && fullscreenSupported !== false`), `face`, and `screenShare` (only if `LIVE_INVIGILATION_ENABLED === "true" && screenShareSupported === true`).
  3. `POST /api/exam/preflight/rules-accepted`: records `rules_accepted_at` after `system_check_completed_at`.
- **Waiting Room:** If exam has `exam_start_at` in the future, `POST /api/exam/session/start` returns `{ waiting: true, serverTime, examStartAt, secondsUntilStart }` without creating an `exam_sessions` row.
- **Proctoring Event Queue (`proctoringQueue.js`, `MonitoringContext.jsx`):**
  - Persists events locally with `{ clientEventId, occurredAt, eventType, eventMessage }`. Flushes sequentially on enqueue, every `5s`, and on network recovery.
  - Backend `record_exam_event` deduplicates by `(session_id, client_event_id)` and runs `riskScoring.service.js`. Violations do **not** auto-block (`blocked: false`); admins monitor risk scores and alerts.
- **Real-Time Admin Controls (`useExamRealtime.js`):**
  - Socket.IO `/proctoring` namespace (`transports: ['websocket', 'polling']`, `auth: { token, role: 'student', tabId, sessionId }`) + REST fallback poll `GET /api/exam/session/control-state` (`4s` when `PAUSED`, `15s` active).
  - Handles `exam:warn`, `exam:paused` (server shifts deadlines on resume), `exam:resumed`, `exam:force_submitted`, `exam:terminated`, `exam:session_conflict`.
- **Live Invigilation (`LiveInvigilationContext.jsx`):**
  - Checks `GET /api/live-invigilation/config`. When `enabled && configured`:
  - Requests token via `POST /api/live-invigilation/sessions/token` (returns LiveKit `url`, `token`, `roomName`, `liveSessionId`, `privacyNotice`).
  - Connects to LiveKit SFU (`autoSubscribe: false`), publishes Camera (`Track.Source.Camera`) and ScreenShare (`Track.Source.ScreenShare` where supported).
  - Polls `GET /api/live-invigilation/inbox` every `4s` for admin-initiated chat & incoming two-way audio call requests (`REQUESTED` → student accepts/declines; private audio room with mic published only on explicit acceptance).
  - Sends heartbeat to `POST /api/live-invigilation/sessions/status` every `15s`.

---

## 4. Audit of `GTST-Plus-Mobile-Starter` (Gaps vs Reference Website)

`GTST-Plus-Mobile-Starter` is a 238-line single-file prototype (`App.tsx`) with significant missing functionality compared to the GTST+ website:

| Area | Starter Status | Gap vs GTST+ Website |
|---|---|---|
| **Screens** | 6 screens in one `App.tsx` | Missing `StudentConfirmPage`, `ProfilePage`, `SummaryPage`, `SuccessPage`, `ExamWaitingRoom`; no React Navigation stack/tabs |
| **Visual Design** | Approximate blue palette, generic cards | Missing exact GTST+ tokens (`#0f172a` navy, `#2e5bdb` blue, `#1c8a4c` green, `#f4f6fa` bg), branding logo/name from `/api/exam/branding`, live IST clock in header, footer with official site & helpline numbers (`secureMode` during exam) |
| **Failover API** | Single `API_URL`, no timeout | Missing `15s` timeout + `PRIMARY_API_URL` / `BACKUP_API_URL` failover |
| **System Check** | Basic permission buttons only; hard-blocks `fullscreenRequired` | Missing 24-bar audio level meter & sound detection check, missing 3-2-1 check-in photo capture & upload (`/api/exam/system-check/screenshot`), missing face detection integration, missing `fullscreenSupported` handling (blocks unnecessarily instead of using Android immersive mode / reporting `fullscreenSupported: false` on iOS), missing `SecurityChecklistCard` |
| **Proctoring Rules** | Static text fallback only | Missing `GET /api/exam/mock-video` player with anti-seek/anti-skip enforcement when `videoRequired: true` |
| **Exam Workflow** | Basic single question view | Missing dual timers (Exam remaining + Question remaining) with monotonic `createCountdown` & 20s final-countdown banner, missing Subject progress panel, missing Question Progress bar, missing Clear Answer & Skip buttons, missing Read-only Review Modal, missing `clientSeq` draft queue & `clientMutationId` idempotent advance, missing offline pending answer persistence (`AsyncStorage`), missing `control-state` + Socket.IO realtime admin controls (Warn/Pause/Resume/Force-Submit/Terminate) |
| **Monitoring & LiveKit** | Not implemented | Missing `MonitoringContext` durable event queue, `AppState` focus/background violation reporting, LiveKit native video/audio/screen-share integration, Privacy Notice modal, Invigilator Chat drawer, 2-way audio call modal |
| **Android / iOS Native Config** | Basic `app.json` | Missing Android `FOREGROUND_SERVICE_MEDIA_PROJECTION` config/module spec, iOS ReplayKit evaluation/handling, tablet/landscape responsive layouts, safe areas |

---

## 5. Build & Environment Audit (Local Workstation)

- **Node.js:** `v22.23.2` / **npm:** `10.9.8`
- **Java:** OpenJDK `17.0.18`
- **Android SDK:** `adb` 37.0.0 detected at `C:\Users\USER1\AppData\Local\Android\Sdk\platform-tools\adb.exe`
- **EAS CLI:** Not globally installed (`npx eas-cli` or local devDependency can be used)
- **OS:** Windows 10 (`win32`). Note: Android native builds (Gradle APK/AAB) can run locally on Windows or via EAS Build; iOS native `.ipa`/Xcode archive builds require macOS or Expo EAS cloud build.
- **Security Audit Note:** Root repo contains `backend/.env` and `GTST-EXAM-MOCK-2.pem` on disk (ignored or local). Mobile app must **never** bundle or reference backend `.env` secrets, JWT secrets, Supabase service-role keys, or LiveKit API secrets — only `EXPO_PUBLIC_API_URL` and optional `EXPO_PUBLIC_BACKUP_API_URL`.

