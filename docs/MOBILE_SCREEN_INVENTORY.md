# GTST+ Mobile App — Phase 0 Screen Inventory

**Reference Source:** `src/App.jsx`, `src/pages/*.jsx`, `src/components/**/*.jsx`, `src/index.css`, `src/App.css`

Every student-facing screen, sub-state, modal, and global overlay on the GTST+ website is cataloged below.

---

## Visual Design Tokens (from `src/index.css` & `src/App.css`)

- **Colors:**
  - `--navy`: `#0f172a` | `--navy-2`: `#162744` | Exam header: `#132340`
  - `--blue`: `#2e5bdb` | `--blue-dim`: `#446fe5` | `--blue-tint`: `#eef4ff`
  - `--bg`: `#f4f6fa` | Exam bg: `#eef2f8` / `#f5f7fa` | `--card`: `#ffffff`
  - `--ink`: `#132140` | `--ink-muted`: `#5e6b85` | `--ink-faint`: `#8996ad`
  - `--border`: `#dee5f0` | `--border-soft`: `#eaeff7`
  - `--success`: `#1c8a4c` | `--success-tint`: `#e9f7ef`
  - `--warning`: `#b9690e` | `--warning-tint`: `#fdf1e2`
  - `--danger`: `#c0392e` | `--danger-tint`: `#fbeae8`
- **Typography:** Display `Sora`, Body `Inter`, Mono `IBM Plex Mono` (`tabular-nums` for clocks/timers/IDs).
- **Radii:** `--radius`: `10px`, `--radius-lg`: `16px`, buttons `8px`/`10px`, badges `20px`/`999px`.
- **Shared Chrome:**
  - `Header`: Dark navy gradient (`#0f172a` → `#101d34`), white rounded logo badge (`42-48px`), `orgLine` + `subLine` (split on `" · "`), live `HH:MM:SS IST` clock, `Logout` button when authenticated.
  - `Footer`: `#162744` bar with `www.givelaurelsfoundation.com`, `Need help?` + 3 helpline numbers (`93478 23942`, `93478 23943`, `93478 13943`), copyright `© <year> · <examName>`. `secureMode` disables clickable links/dialing during `/exam`.

---

## Screen 1: Student Login (`Landing.jsx`)

- **Existing Route:** `/` (alias `/student-login` redirects to `/`)
- **Visual Reference:** Centered `login-card-large` (`maxWidth: 560px`) over `#f4f6fa` background with subtle blue top radial glow, `Header` top, `Footer` bottom.
- **Components Used:** `Header`, `Footer`, branding logo (`BrandingContext.logoUrl`), Aadhaar input, Date of Birth input, error `notice-box`, primary submit button.
- **Data Displayed:** Dynamic `examName` & `logoUrl` from `BrandingContext` (`GET /api/exam/branding`, fallback `'Global Talent Scholarship Test Plus · South India Level'` + bundled `logo-gtst.png`).
- **API Calls:** `GET /api/exam/branding` (on app boot), `POST /api/exam/auth/login` (`{ aadhaarNumber, dateOfBirth }`, optional expired `Authorization` header for same-device recovery).
- **User Actions:** Type 12-digit Aadhaar (masked `secureTextEntry`, numeric keyboard, strips non-digits, max 12), pick/enter Date of Birth (`YYYY-MM-DD`), press `Login` (shows `Verifying...`).
- **Validation Rules:** Aadhaar must match `/^\d{12}$/`; DOB must be valid `YYYY-MM-DD` calendar date; both required.
- **Navigation Behaviour:** On `result.success === true`, navigates `replace` to `/student-confirm`.
- **Loading States:** `loading` disables button and changes label to `"Verifying..."`.
- **Error States:** Displays `error || sessionError` in red-tinted `notice-box` (`⚠ ...`). Handles `400` invalid input, `401` wrong Aadhaar/DOB, `409 SESSION_ACTIVE` (already active on another device), `500`/`503` server error.
- **Empty States:** Empty controlled inputs with placeholders (`"Enter 12-digit Aadhaar number"`, `"YYYY-MM-DD"`).
- **Permissions Required:** None (Internet only).

---

## Screen 2: Student Identity Confirmation (`StudentConfirmPage.jsx`)

- **Existing Route:** `/student-confirm` (`ProtectedRoute`)
- **Visual Reference:** `Header`, centered `"Welcome, <FirstName>"` heading + subtitle, white `confirm-card` (`maxWidth: 640px`) with 2-column `student-info-grid`, amber `notice-box`, full-width primary CTA.
- **Components Used:** `Header`, `Footer`, `usePreventBackNavigation`.
- **Data Displayed:** `student.name`, `student.registrationId` (mono), `student.hallTicketNumber` (mono), `student.class`, `student.examDate`.
- **API Calls:** None directly (reads `AuthContext.student`; background `heartbeat` runs every 30s).
- **User Actions:** Verify details; tap `"Continue to Dashboard →"` (`resetSystemCheck()` then navigate).
- **Validation Rules:** Requires authenticated `student`; otherwise redirects to `/`.
- **Navigation Behaviour:** Back navigation blocked; CTA replaces route to `/dashboard`. Header `Logout` clears session and goes to `/`.
- **Loading / Error / Empty States:** Immediate render from authenticated session; `null`/missing fields rendered cleanly.
- **Permissions Required:** None.

---

## Screen 3: Student Dashboard (`StudentDashboardPage.jsx`)

- **Existing Route:** `/dashboard` (`ProtectedRoute`)
- **Visual Reference:** `Header`, `"<examName> Student Portal"` heading, 2-column `dash-grid` (`1.15fr` Instructions card left, `0.85fr` Exam Information card right on desktop/tablet; stacked on mobile).
- **Components Used:** `Header`, `Footer`, `SECTION_META` icons, numbered `instructions-list`, agreement checkbox (`check-row`), `Start Examination` / `View Completion` button.
- **Data Displayed:**
  - Left card: 9 dynamic instruction bullets (total minutes, total questions & section count, `secondsPerQuestion`-second timer, total marks & no negative marking, forward-only sequence, refresh/reconnect resume, single-device rule, stable internet, auto-submit on expiry).
  - Right card: 3-up `stat-mini-grid` (`MINUTES`, `QUESTIONS`, `MARKS`), `section-pattern-mini` rows (`icon + subjectName` | `N Q · M min`), footer metadata (`student.examName`, `Class <class>`, `Scheduled: <examDate>`).
- **API Calls:** `GET /api/exam/result` (checks `submitted`), `GET /api/exam/info` (live exam + subjects metadata).
- **User Actions:** Toggle `"I have read and understood all examination instructions."`; tap `"Start Examination"` (or `"View Completion"` if `completed === true`).
- **Validation Rules:** `"Start Examination"` disabled until `completionLoaded && (completed || (agreed && examInfo))`.
- **Navigation Behaviour:** Back blocked. `"Start Examination"` calls `resetSystemCheck()` and navigates `replace` to `/system-check`. `"View Completion"` navigates `replace` to `/success`.
- **Loading States:** `"Loading exam instructions…"` and `"Loading exam details…"` until fetches settle.
- **Error States:** If `fetchExamInfo` fails, shows error card with `loadError` (`--danger`) and `"Exam details must load before you begin. Please reload to retry."` (provide explicit Retry button on mobile).
- **Empty States:** If `completed === true`, replaces checkbox with status notice `"Your examination has been completed and submitted."`.
- **Permissions Required:** None.

---

## Screen 4: System Requirements Check (`SystemCheckPage.jsx`)

- **Existing Route:** `/system-check` (`ProtectedRoute`)
- **Visual Reference:** `Header`, `"System Requirements Check"` heading, 2×2 desktop grid (`checks`, `camera`, `mic`, `terms`) stacking on mobile (`camera`, `checks`, `mic`, `terms`), followed by `sysreq-summary` bar, `SecurityChecklistCard`, and full-width green `Start Exam →` CTA.
- **Components Used:** `Header`, `Footer`, `StatusBadge`, `SecurityChecklistCard`, `LiveCameraPreview` (context owner), `useFaceDetection`, `useCamera`, `useMicrophone`, `useFullscreen`, face-warning modal overlay.
- **Data Displayed:**
  - 5 check rows: Camera Access (`Active`/`Blocked`/`Not Required`), Microphone (`Sound Detected`/`Speak to Test`/`Unavailable`/`No Audio Input`/`Not Required`), Fullscreen Mode (`Enabled`/`Not Active`/`Unsupported`/`Not Required`), Face Recognition (`Face Detected`/`No Face Detected`/`Multiple Faces`/`Unavailable`/`Not Required`), Screen Sharing (`Shared`/`Required`/`Mobile Optional`/`Mobile N/A`/`Not Required`).
  - 24-bar `mic-meter` with live audio level & hints (`no-signal`, `muted`, `needsActivation`).
  - Live Camera Preview with green/red outline (`face-ok`/`face-missing`), face status badge, 3-2-1 capture countdown overlay, captured check-in photo preview & tag.
  - Terms & Conditions card with `"I Agree — Accept Terms & Conditions"` button & capture status.
  - Summary bar (`"X of Y checks passed"` or `"✓ All system checks passed"`).
  - `SecurityChecklistCard` (6-row device capability summary).
- **API Calls:**
  - `GET /api/exam/settings` & `GET /api/live-invigilation/config` (via contexts)
  - `POST /api/exam/presence` (`stage: "SYSTEM_CHECK"`, immediately + every `10s`)
  - `POST /api/exam/system-check/screenshot` (multipart JPEG `screenshot`, retried up to 2x at `1s`, `2s`)
  - `POST /api/exam/preflight/system-check` (`{ camera, microphone, fullscreen, fullscreenSupported, face, screenShare, screenShareSupported }`)
- **User Actions:** Grant Camera/Mic permissions, Start/Retry Microphone Test, Enter Fullscreen (if supported), Allow Screen Share (if required/supported), tap `"I Agree — Accept Terms & Conditions"` (triggers 3s countdown + photo capture + upload when `photoCaptureEnabled`), tap `"Start Exam →"`, dismiss face-warning modal (`OK`).
- **Validation Rules:** All admin-required & platform-supported checks must pass (`allChecksPass`), `termsAccepted === true`, and `screenshotGateSatisfied === true` before `"Start Exam →"` enables.
- **Navigation Behaviour:** Back blocked. On `submitSystemCheck` success, sets `completeSystemCheck()` and navigates `replace` to `/proctoring-rules`.
- **Loading States:** `"Checking…"`, `"Starting face detection…"`, `"Checking live screen-sharing policy…"`, photo phases (`Preparing Camera…` → `3` → `2` → `1` → `Capturing…` → `Saving Photo…` → `Photo Captured ✓`), `Confirming…`.
- **Error States:** Camera/Mic/Face/ScreenShare inline errors with `Retry` buttons; `PhotoCaptureError` with `"Retry Capture"`; `CHECK_IN_PHOTO_REQUIRED` resets photo gate; `400 SYSTEM_CHECK_INCOMPLETE` displays `startError`; Face warning modal for `none` (after 1.2s grace) or `multiple` (repeats every 3s if dismissed while still multiple).
- **Empty States:** Disabled checks show `"— Not Required"`.
- **Permissions Required:** Camera (`CAMERA`), Microphone (`RECORD_AUDIO`), Screen Share (`MediaProjection` on Android where enabled/supported; optional/N/A on iOS).

---

## Screen 5: Exam Proctoring & Rules (`ExamProctoringRulesPage.jsx`)

- **Existing Route:** `/proctoring-rules` (`ProtectedRoute` + `SystemCheckRoute`)
- **Visual Reference:** `Header`, `"Exam Proctoring & Rules"` heading, 2-column layout (Exam Process Video sticky left + Rules & Regulations right; single column if no video), full-width green `"Continue to Exam →"` CTA below. Plus floating `LiveCameraPreview` corner widget & `LiveInvigilationOverlay` pill.
- **Components Used:** `Header`, `Footer`, `LiveCameraPreview`, `ExamSafety`, `LiveInvigilationOverlay`.
- **Data Displayed:**
  - Exam Process Video (`videoSrc`, custom play overlay `"Play video with sound"` / `"Resume video with sound"`, progress bar, `m:ss / m:ss` + `"Skipping ahead is disabled"` / `"Video completed"`).
  - Numbered list of active rules from `GET /api/exam/rules` (fallback to 10 `FALLBACK_RULES` if empty/failed).
  - Screen-share prompt card if `screenShareBlocked` or `screenShareOptionalPrompt`.
- **API Calls:**
  - `GET /api/exam/mock-video`
  - `GET /api/exam/rules`
  - `POST /api/exam/presence` (`stage: "RULES"`, immediately + every `10s`)
  - `POST /api/exam/preflight/rules-accepted`
- **User Actions:** Play/pause video (seeking forward past `maxWatchedTime` snapped back; playback rate locked to `1.0x`), Retry Video on error/stall, Allow Screen Share if prompted, tap `"Continue to Exam →"`.
- **Validation Rules:** If `examSettings.videoRequired` is true, video must exist, have no error, and have played to completion (`videoCompleted === true`). Also blocked if `screenShareBlocked` is true.
- **Navigation Behaviour:** Back blocked. On `acceptProctoringRules` success, calls `completeProctoringRules()` and navigates `replace` to `/exam`. If backend returns `403 PREFLIGHT_REQUIRED`, resets system check and redirects to `/system-check`.
- **Loading States:** `"Loading administrator video…"`, `"Loading…"`, `"Confirming…"`.
- **Error States:** `20s` video stall timeout error + `"Retry Video"` button; `continueError` alert; `ExamSafety` modal if camera/mic/fullscreen drops.
- **Empty States:** If `videoSrc` is null and `!videoGateActive`, single-column rules layout.
- **Permissions Required:** Camera & Microphone active; Screen Share if required/supported.

---

## Screen 6: Exam Waiting Room (`ExamWaitingRoom.jsx`)

- **Existing Route:** `/exam` (rendered conditionally when `waitingForStart` is set by `POST /api/exam/session/start`)
- **Visual Reference:** `Header`, centered `info-card` (`maxWidth: 480px`) with `"Your Exam Hasn't Started Yet"`, scheduled start time in IST, large tabular countdown (`HH:MM:SS` or `MM:SS`), instruction not to close.
- **Components Used:** `Header`, `Footer`.
- **Data Displayed:** `examName`, formatted IST `examStartAt`, server-offset-anchored `secondsLeft` countdown.
- **API Calls:** Polls `POST /api/exam/session/start` every `8s` and immediately when countdown reaches `0`.
- **User Actions:** Passive wait (plus optional manual Refresh button on mobile if needed, matching `onRefresh`).
- **Validation Rules:** Server clock (`POST /api/exam/session/start`) is sole gate; device clock changes cannot unlock exam early.
- **Navigation Behaviour:** Automatically transitions into `ExamPage` question view when server starts session.
- **Loading / Error / Empty States:** Shows `--:--` until `secondsLeft` computes.
- **Permissions Required:** Same as `/exam`.

---

## Screen 7: Live Examination (`ExamPage.jsx`)

- **Existing Route:** `/exam` (`ProtectedRoute` + `SystemCheckRoute` + `ProctoringRoute`)
- **Visual Reference:**
  - Sticky dark navy `.exam-header` (`#132340`): Exam logo, exam name, `"Question X of Y · <Subject>"`, dual timer badges (`Exam remaining` + `Question remaining` with red `.low` / pulsing `.timer-final` at `<=20s`), student name + regId, and top-right live camera thumbnail (`88×68` mobile, `132×96` desktop) with `"Camera live"` / `"● LIVE"` label.
  - Banners: offline banner, info/danger banners, Invigilator Warning red alert bar with `Acknowledge`, floating red `.exam-final-warning` at `<=20s`, floating `"Answer saved"` toast (`1.2s`).
  - Desktop 3-column `.exam-body` (`200px` subject summary | `1fr` question panel | `220px` side actions + proctoring monitor); Mobile/Tablet stacked order: **Review/Submit actions** → **Question panel** → **Subject boxes** → **Proctoring Monitor**.
  - `Footer` with `secureMode={true}` (non-clickable text).
- **Components Used:** `Footer`, `ExamSafety`, `LiveInvigilationOverlay`, `useExamRealtime`, `useFaceDetection`, `usePreventBackNavigation`.
- **Data Displayed:**
  - Current question: `Question X of Y`, `<marks> mark(s)`, completion progress bar (`completedCount of totalQuestions`, `%`), optional `q.passage`, `q.questionText`, 4 options `A–D`, `draftMessage` (`Choose one answer.` / `Saving answer…` / `Answer saved.` / `Answer pending. Reconnect to save.` / `Answer could not be saved...`), flow note.
  - Subject summary cards: per-subject `answered / total`, green progress bar, numbered status tiles (`current`, `answered`, `unanswered`, `upcoming` — **not clickable**).
  - Proctoring Monitor: Camera badge, low-light hint, 14-bar Mic meter + activity label (`Active · Voice detected` / `Background noise` / `Quiet` / `No signal`), overall `Proctoring Status` badge, security lock note.
- **API Calls:**
  - `POST /api/exam/session/start` (on mount / resume)
  - `GET /api/exam/info`, `GET /api/exam/navigation?sessionId=...`, `GET /api/exam/current-question`
  - `POST /api/exam/presence` (`stage: "IN_EXAM"`, every `10s`)
  - `POST /api/exam/answers/draft` (on option select / clear, with `clientSeq`)
  - `POST /api/exam/answers` (on `Next` / `Skip` / `Save & Submit` / timer expiry, with `clientMutationId`)
  - `POST /api/exam/session/submit` (voluntary submit)
  - `GET /api/exam/session/control-state` (Socket.IO fallback poll `4s`/`15s`) & Socket.IO `/proctoring`
  - `POST /api/exam/proctoring/event` (queued via `MonitoringContext`)
  - LiveKit endpoints (`/api/live-invigilation/sessions/token`, `join`, `status`, `leave`, `screen-share/event`, `inbox`, `messages/reply`, `calls/:id/*`)
- **User Actions:** Select option A–D, Clear answer, Skip (only enabled when `ans.sel === null`), Next / Save & Submit (if `ans.sel === null`, shows inline prompt `"Choose an answer, or use Skip to leave this question unanswered."`), Review the Exam (opens read-only `review-modal`), Submit the Exam (opens `submitConfirmOpen` modal), Acknowledge violation popup / Invigilator warning, Retry Camera / Resume Mic / Reconnect LiveKit, Chat with Invigilator, Accept/Decline/End 2-way audio call.
- **Validation Rules:** Forward-only; answers disabled when `isAdvancing || submitting || timeLeft <= 0 || examTimeLeft === 0 || fullscreenExited`; Skip disabled when option selected; `advancingRef` prevents double-submit/race with auto-advance.
- **Navigation Behaviour:** Back blocked. Auto-advances on `timeLeft === 0` or `examTimeLeft === 0` (waits if offline, retries on reconnect). Navigates `replace` to `/success` when `autoSubmitted || submitted` or to `/summary` if `examComplete` without auto-submit.
- **Loading States:** `"Preparing your examination…"`, `"Saving…"`, `"Submitting…"`, `"Loading your examination…"`.
- **Error States:** Full-page states for `PAUSED` (with `"Check Resume Status"`), `TERMINATED` (with `"Return to Home"`), `BLOCKED`, `SUBMITTED` (`"Exam Already Submitted"`), `SESSION_EXPIRED` (401 -> `"Log In Again"`), `PREFLIGHT_REQUIRED` (`"Go to System Check"`), generic error (`"Retry"`), plus `fullscreenExited` blocking overlay, offline banner, and violation modal (`CAMERA_DISABLED`, `MULTIPLE_FACE`, `NO_FACE`, `MICROPHONE_DISABLED`, `RIGHT_CLICK`, `TAB_SWITCH`, `WINDOW_BLUR`, `FULLSCREEN_EXIT`).
- **Permissions Required:** Camera, Microphone, Screen Share (Android where supported & enabled), Foreground/AppState monitoring.

---

## Screen 8: Examination Summary (`SummaryPage.jsx`)

- **Existing Route:** `/summary` (`ProtectedRoute` + `SystemCheckRoute` + `ProctoringRoute`)
- **Visual Reference:** `Header`, `"Examination Summary"` heading, `summary-grid` (`maxWidth: 760px`) containing section table (`Section`, `Attempted`, `Unattempted`, `Progress` bar), two dark navy `total-row` bars (`Total Attempted`, `Total Unattempted`), submit confirmation card + modal.
- **Components Used:** `Header`, `Footer`, `ExamSafety`, `LiveCameraPreview`, `usePreventBackNavigation`.
- **Data Displayed:** Section-wise counts & percentages (`100%` green, `<100%` amber), `totalDone / totalQ`, `totalUnattempted / totalQ`.
- **API Calls:** `initExam()` on mount (reconciles if already submitted or not complete), `POST /api/exam/session/submit` via `finalizeSubmission()`.
- **User Actions:** Tap `"Submit Examination"`, then `"Confirm Submission"` or `"Cancel"` in modal.
- **Validation Rules:** Flushes any pending draft before calling `/session/submit`; handles `submittedAt` race gracefully as success.
- **Navigation Behaviour:** Back blocked. Navigates `replace` to `/success` on submission; redirects to `/exam` if `initExam` finds `!examComplete`.
- **Loading / Error States:** `"Loading your examination summary…"`, `"Submitting…"`, inline `submitError` in modal.
- **Permissions Required:** Proctoring coverage remains active until submission completes.

---

## Screen 9: Exam Completion / Success (`SuccessPage.jsx`)

- **Existing Route:** `/success` (`ProtectedRoute`)
- **Visual Reference:** `Header`, centered `success-card` (`maxWidth: 520px`) with green checkmark circle (`✓`), `"Exam Completed Successfully"`, `success-info` summary rows, thank-you note, redirect status.
- **Components Used:** `Header`, `Footer`, `usePreventBackNavigation`.
- **Data Displayed:** `student.name`, `student.registrationId` (mono), `examName`, `Submission Time (IST)` (`Asia/Kolkata` `HH:MM`), `Questions Attempted` (`attempted / total`).
- **API Calls:** `GET /api/exam/result`.
- **User Actions:** Website auto-redirects to `https://www.givelaurelsfoundation.com/` after `3s` once confirmed. *(Mobile adaptation: show confirmed completion card + explicit buttons to open the official portal via `Linking.openURL`, view Profile/Result, or return to Dashboard — do not trap or unexpectedly boot student out of app without navigation).*
- **Validation Rules:** If `data.submitted` is false, redirects to `/dashboard`.
- **Loading / Error States:** `"Confirming Examination Submission"` → `"Checking your attempt with the examination server…"` + `"Retry verification"` button on error.
- **Permissions Required:** None (camera/mic released on route entry).

---

## Screen 10: Student Profile (`ProfilePage.jsx`)

- **Existing Route:** `/profile` (`ProtectedRoute`)
- **Visual Reference:** `Header`, `"Student Profile"` heading, 2-column `dash-grid` (`Profile Details` card + `Result` card).
- **Components Used:** `Header`, `Footer`.
- **Data Displayed:** `student.name`, `student.registrationId`, `student.hallTicketNumber`, `student.class`, `examName`, `student.examDate`.
- **API Calls:** None directly (`AuthContext` + `BrandingContext`).
- **User Actions:** Tap `"View Result Status"`.
- **Navigation Behaviour:** Navigates to `/result`.
- **Permissions Required:** None.

---

## Screen 11: Examination Result (`ResultPage.jsx`)

- **Existing Route:** `/result` (`ProtectedRoute`)
- **Visual Reference:** `Header`, centered `"Examination Result"` heading, `summary-grid` card with student name, registration ID + class, large score (`totalScore / maxScore`), percentage, 3-up `stat-mini-grid` (`CORRECT`, `WRONG`, `UNANSWERED`), `"Back to Profile"` secondary button.
- **Components Used:** `Header`, `Footer`.
- **Data Displayed:** Student identity + server-computed result (only when `published === true`).
- **API Calls:** `GET /api/exam/result`.
- **User Actions:** Tap `"Back to Profile"`.
- **Loading / Error / Empty States:** `"Loading your result…"`; error message in `--danger`; empty states for `submitted === false` (`"No submitted examination was found for your account."`) and `published === false` (`"Your result has not been published yet..."`).
- **Permissions Required:** None.

---

## Global Overlay: Live Invigilation (`LiveInvigilationOverlay.jsx`)

- **Shown On:** `/proctoring-rules` and `/exam` when `enabled && isAuthenticated && !submitted && !examComplete`.
- **Sub-Views & Modals:**
  1. **Transparency / Privacy Notice Modal:** Title, 4 bullet points (`monitored`, `access`, `audioPolicy`, `retentionPolicy`), `"I Understand & Continue Exam"` / `"Close Notice"`.
  2. **Status Pill (bottom-left on web; docked/floating compact bar on mobile):** Connection dot + label (`Live Video Active`, `Connecting Live Video...`, `Reconnecting Video...`, `Video Offline (Exam Continues)`, `Camera Standby`, or `Camera Permission Denied/Disconnected`), `connectionQuality` badge (`EXCELLENT`/`GOOD`/`POOR`/`LOST`), Screen Share action button (`Share My Screen` / `Screen Shared · Stop` / `Resume Screen Share` / `Screen N/A (Mobile)`), `Reconnect` button when disconnected/failed, `Messages` button with red unread count badge, `Privacy` link.
  3. **Invigilator Communication Drawer:** Chat history (`Invigilator` left blue bubble, `You` right dark bubble + timestamps), reply input (`maxLength: 1000`, disabled unless `conversationExists`), `Send` button.
  4. **Incoming Two-Way Audio Call Modal:** `"Incoming Two-Way Audio Call Request"` with `"Decline"` and `"Accept & Enable Mic"`.
  5. **Active Two-Way Audio Call Banner:** Top green pill `"Two-Way Invigilator Audio Active — Your Microphone Is On"` + `"End Audio Call"` button.

