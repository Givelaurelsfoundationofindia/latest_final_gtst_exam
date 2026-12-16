# GTST+ Mobile App — Phase 0 API Inventory

**Source of Truth:** `backend/src/server.js`, `backend/src/routes/*.routes.js`, `backend/src/controllers/*.controller.js`  
**Base URL Resolution (Mobile):** `EXPO_PUBLIC_API_URL` (Primary) with automatic failover on network failure / `502` / `504` to `EXPO_PUBLIC_BACKUP_API_URL` (15s timeout per attempt, matching `src/components/utils/api.js`).  
**Authentication Header:** `Authorization: Bearer <student_jwt>` (except public routes `/api/health`, `/api/exam/branding`, `/api/live-invigilation/config`, `/api/exam/auth/login`).

---

## 1. Public & Health Endpoints

| Method | Path | Auth | Request | Response | Controller / DB Dependency |
|---|---|---|---|---|---|
| `GET` | `/api/health` | None | — | `{ success, server, serverTime }` | `server.js` |
| `GET` | `/api/ready` | None | — | `{ success, ready, serverTime, examDb }` | `server.js` / `rds.js` |
| `GET` | `/api/exam/branding` | None | — | `{ success, branding: { examName, logoUrl, updatedAt } \| null }` | `branding.controller.js` → `exam_branding`, Supabase `exam-branding` bucket |

---

## 2. Student Authentication Endpoints (`/api/exam/auth`)

| Method | Path | Auth | Request Payload | Response Structure | Errors & Rate Limit | Controller / DB |
|---|---|---|---|---|---|---|
| `POST` | `/api/exam/auth/login` | None (optional expired `Bearer` for same-device lease recovery) | `{ aadhaarNumber: string (12 digits), dateOfBirth: string ("YYYY-MM-DD") }` | `{ success, message, token, loginExpiresAt, student: { registrationId, hallTicketNumber, name, class, examName, examDate } }` | `400` invalid Aadhaar/DOB, `401` wrong credentials, `409 SESSION_ACTIVE` (other device), `409` duplicate registration, `429` (10 / 15m per IP+Aadhaar hash), `500`/`503` | `auth.controller.js` → Registration Supabase `registrations` (RO), RDS `exam_candidates`, `acquire_student_login_session` RPC, `student_presence` |
| `POST` | `/api/exam/auth/heartbeat` | `studentAuth` | — | `{ success, serverTime, expiresAt, token? }` (rotates `token` within 10m of expiry) | `401`, `409 SESSION_EXPIRED`, `429` (40/m), `503` | `auth.controller.js` → `touch_student_login_session` RPC |
| `POST` | `/api/exam/auth/logout` | `Bearer` (expired allowed) | — | `{ success, message }` | `401`, `503` | `auth.controller.js` → `release_student_login_session` RPC |

---

## 3. Pre-Exam & Result Endpoints (`/api/exam`)

All require `studentAuth` (except `/branding`).

| Method | Path | Request | Response | Errors / Rate Limit | Controller / DB |
|---|---|---|---|---|---|
| `GET` | `/api/exam/info` | — | `{ success, exam: { id, examCode, examName, examDate, secondsPerQuestion, totalQuestions, totalMarks, totalDurationSeconds }, subjects: [{ subjectId, subjectKey, subjectName, displayOrder, subjectIndex, questionCount, totalMarks, durationSeconds }] }` | `404 NO_ACTIVE_EXAM` / `NO_CLASS_CONTENT`, `429` (120/m), `503` | `exam.controller.js` → `exams`, `classes`, `subjects`, `questions` (or `exam_attempt_questions`) |
| `GET` | `/api/exam/settings` | — | `{ success, settings: { cameraRequired, photoCaptureEnabled, microphoneRequired, fullscreenRequired, proctoringEnabled, faceDetectionEnabled, videoRequired, networkMonitoringEnabled, tabSwitchMonitoringEnabled } }` | `500` | `exam.controller.js` → `exam_settings` |
| `GET` | `/api/exam/rules` | — | `{ success, rules: [{ id, text }] }` | `500` | `rules.controller.js` → `exam_rules` |
| `GET` | `/api/exam/mock-video` | — | `{ success, video: { id, title, description, fileName, fileSize, mimeType, storagePath, url, createdAt, updatedAt } \| null }` | `500` | `mockVideo.controller.js` → `mock_videos`, Supabase `mock-videos` bucket |
| `POST` | `/api/exam/presence` | `{ stage: "SYSTEM_CHECK" \| "RULES" \| "IN_EXAM" }` | `{ success: true, recorded?: false }` | `400` invalid stage | `exam.controller.js` → `student_presence` |
| `POST` | `/api/exam/system-check/screenshot` | `multipart/form-data`, field `screenshot` (JPEG/PNG, `<= 5 MB`) | `{ success, applicable, captured?, replaced?, alreadyExisted? }` | `400` missing/invalid image, `413` too large, `429` (15 / 10m), `500` | `screenshot.controller.js` → Supabase private bucket `system-check-screenshots`, RDS `system_check_screenshots`, `exam_preflight` |
| `POST` | `/api/exam/preflight/system-check` | `{ camera, microphone, fullscreen, fullscreenSupported, face, screenShare, screenShareSupported }` | `{ success: true, systemCheckCompleted: true }` | `400 SYSTEM_CHECK_INCOMPLETE` (`failed[]`) / `CHECK_IN_PHOTO_REQUIRED`, `404`, `429` (30 / 10m), `503` | `preflight.controller.js` → `exam_preflight`, `system_check_screenshots`, `exam_settings` |
| `POST` | `/api/exam/preflight/rules-accepted` | — | `{ success: true, rulesAccepted: true }` | `403 PREFLIGHT_REQUIRED`, `404`, `429` (30 / 10m), `503` | `preflight.controller.js` → `exam_preflight` |
| `GET` | `/api/exam/result` | — | `{ success, submitted, published, completion?: { sessionId, examName, submittedAt, totalQuestions, attemptedQuestions }, result?: { examName, submittedAt, totalScore, maxScore, percentage, totalQuestions, correctAnswers, wrongAnswers, unanswered } }` | `500` | `exam.controller.js` → `exam_sessions`, `exams`, `exam_answers`, `exam_attempt_questions` |

---

## 4. Exam Session, Questions, Answers & Proctoring (`/api/exam`)

All require `studentAuth`.

| Method | Path | Request | Response | Errors / Rate Limit | Controller / DB |
|---|---|---|---|---|---|
| `POST` | `/api/exam/session/start` | — | **Waiting:** `{ success, waiting: true, serverTime, examStartAt, secondsUntilStart }` <br>**Live:** `{ success, session: { id, status, currentSubjectIndex, currentQuestionIndex, currentPosition, totalQuestions, startedAt, deadlineAt, remainingSeconds }, exam: { id, examCode, examName, secondsPerQuestion, totalQuestions }, serverTime, questionDeadlineAt, remainingSeconds, examTiming }` | `403 PREFLIGHT_REQUIRED` / `RULES_NOT_ACCEPTED` / `EXAM_PAUSED` / `EXAM_TERMINATED` / `SUBMITTED`, `404`, `409` attempt codes, `429` (40/m), `503` | `session.controller.js` → `start_exam_attempt` RPC, `init_exam_attempt` RPC, `exam_sessions`, `system_check_screenshots` |
| `GET` | `/api/exam/current-question` | — | `{ success, examComplete, sessionId, exam, subjectIndex, questionIndex, totalSubjects, totalQuestions, sequenceNumber, currentPosition, subject, question: { id, questionNumber, sequenceNumber, questionText, passage, options: { A, B, C, D }, marks, subject }, selectedOption, serverTime, questionDeadlineAt, remainingSeconds, examTiming }` | `403 EXAM_PAUSED` / `EXAM_TERMINATED` / `SUBMITTED`, `404`, `503` | `exam.controller.js` → `exam_sessions`, `exam_attempt_questions`, `exam_answers` |
| `GET` | `/api/exam/navigation?sessionId=<uuid>` | Query `sessionId` | `{ success, sequential: true, status, totalQuestions, currentPosition, currentSubjectIndex, currentQuestionIndex, subjects, questions: [{ id, subjectId, subjectKey, subjectName, subjectIndex, questionIndex, questionNumber, position, sequenceNumber, answer, answered, visited, locked }] }` | `403`, `404`, `503` | `navigation.controller.js` → `exam_sessions`, `exam_attempt_questions`, `exam_answers` |
| `POST` | `/api/exam/answers/draft` | `{ sessionId, questionId, selectedOption: "A"\|"B"\|"C"\|"D"\|null, clientSeq? }` | `{ success, selectedOption?, serverTime, draftSaved: boolean, staleIgnored?: boolean }` | `400`, `403`, `409 STALE_QUESTION` / `QUESTION_EXPIRED` / `ACTIVE_SESSION_REQUIRED`, `429` (60/m), `503` | `answer.controller.js` → `save_exam_answer` RPC (`p_advance=false`) |
| `POST` | `/api/exam/answers` | `{ sessionId, questionId, selectedOption, timeSpentSeconds?, clientMutationId? }` | `{ success, message, timedOut, autoSubmitted, status, submittedAt, sectionComplete, examComplete, nextSubjectIndex, nextQuestionIndex, sequenceNumber, totalQuestions, nextQuestion, serverTime, questionDeadlineAt, remainingSeconds, examTiming, idempotentReplay? }` | Same + `409 MUTATION_CONFLICT` | `answer.controller.js` → `save_exam_answer` RPC (`p_advance=true`) |
| `GET` | `/api/exam/answers/:sessionId` | Param `sessionId` | `{ success, answers: [{ questionId, subjectId, subjectKey, questionNumber, sequenceNumber, selectedOption, isAttempted }] }` | `403`, `404`, `503` | `answer.controller.js` → `exam_answers`, `exam_attempt_questions` |
| `POST` | `/api/exam/session/submit` | `{ sessionId }` | `{ success, message, status: "SUBMITTED", submittedAt, attemptedCount, totalQuestions }` | `400`, `403`, `409`, `429` (40/m), `503` | `session.controller.js` → `submit_exam_attempt` RPC |
| `GET` | `/api/exam/session/control-state` | — | `{ success, sessionId, examId, status, pausedAt, pauseReason, totalPausedSeconds, terminatedAt, terminationReason, submittedAt, timing, latestWarning }` | `500` | `proctoringActions.controller.js` → `exam_sessions`, `proctoring_actions` |
| `POST` | `/api/exam/proctoring/event` | `{ sessionId, eventType, eventMessage?, clientEventId?, occurredAt? }` | `{ success, recorded, duplicate?, eventId?, violation?, violationCount?, blocked: false, riskScore?, riskLevel? }` | `400`, `403`, `404`, `429` (30/m), `503` | `proctoring.controller.js` → `record_exam_event` RPC, `riskScoring.service.js` |

---

## 5. Live Invigilation & Realtime Socket.IO (`/api/live-invigilation` & `/proctoring`)

| Method / Channel | Path / Event | Auth | Payload | Response / Effect |
|---|---|---|---|---|
| `GET` | `/api/live-invigilation/config` | None | — | `{ success, enabled, configured, sfuProvider, supportedSfuProviders, privacyNotice }` |
| `POST` | `/api/live-invigilation/sessions/token` | `studentAuth` | `{ privacyNoticeAccepted, cameraPermission, microphonePermission, microphoneStatus, screenSharePermission, monitoringPlatform ("DESKTOP_WEB"\|"MOBILE_BROWSER"\|"ANDROID_APP"), capabilities, deviceInfo, browserInfo }` | `{ success, url, token, identity, expiresAt, roomName, roomId, liveSessionId, examId, slotKey, slotLabel, privacyNotice }` |
| `POST` | `/api/live-invigilation/sessions/join` | `studentAuth` | `{ liveSessionId, cameraStatus, cameraPermission, microphonePermission, microphoneStatus, monitoringPlatform, capabilities, dedupeKey }` | `{ success, session }` |
| `POST` | `/api/live-invigilation/sessions/status` | `studentAuth` | `{ liveSessionId, connectionStatus?, cameraStatus?, cameraPermission?, microphonePermission?, microphoneStatus?, screenShareStatus?, screenSharePermission?, connectionQuality?, stopReason?, monitoringPlatform?, capabilities?, deviceInfo?, browserInfo?, dedupeKey? }` | `{ success, session, screenShareSession }` |
| `POST` | `/api/live-invigilation/sessions/leave` | `studentAuth` | `{ liveSessionId, dedupeKey? }` | `{ success, left, session? }` |
| `POST` | `/api/live-invigilation/screen-share/event` | `studentAuth` | `{ liveSessionId, status, permissionStatus?, stopReason?, monitoringPlatform?, capabilities?, deviceInfo?, browserInfo?, dedupeKey? }` | `{ success, session, screenShareSession }` |
| `GET` | `/api/live-invigilation/inbox` | `studentAuth` | — | `{ success, examId, conversationExists, conversationId, messages, activeCall }` |
| `POST` | `/api/live-invigilation/messages/reply` | `studentAuth` | `{ messageText (1..1000), clientMessageId? (UUID) }` | `{ success, duplicate?, message }` (`403 ADMIN_INITIATION_REQUIRED` if admin hasn't messaged first) |
| `POST` | `/api/live-invigilation/calls/:callId/accept` | `studentAuth` | `{}` | `{ success, call, audio: { url, token, roomName, identity, expiresAt } }` |
| `POST` | `/api/live-invigilation/calls/:callId/decline` | `studentAuth` | `{ microphonePermission }` | `{ success, call }` |
| `POST` | `/api/live-invigilation/calls/:callId/end` | `studentAuth` or `adminJwtAuth` | `{}` | `{ success, call }` |
| Socket.IO | `/proctoring` (`path: /socket.io`) | `handshake.auth.token` (student JWT) | Client emits `student:bind_session` `{ sessionId }`. Server emits `exam:warn`, `exam:paused`, `exam:resumed`, `exam:force_submitted`, `exam:terminated`, `exam:session_conflict`. | Real-time control actions + conflict detection (`socketServer.js`) |

---

## 6. Backend Compatibility Finding (No Backend Changes Required)

1. **Preflight Fullscreen & ScreenShare Flags:** `preflight.controller.js` already respects `fullscreenSupported !== false` and `screenShareSupported === true`. An iOS native client sending `fullscreenSupported: false` and `screenShareSupported: false` passes cleanly without modifying the backend.
2. **`monitoringPlatform` Enum:** `027_device_capabilities_and_mic_status.sql` restricts `monitoring_platform` to `('DESKTOP_WEB', 'MOBILE_BROWSER', 'ANDROID_APP')`. Android native app sends `"ANDROID_APP"`; iOS native app should send `"MOBILE_BROWSER"` with `deviceInfo: { platform: "iOS", mobile: true, deviceType: "mobile" | "tablet" }` and `browserInfo: { name: "GTST-iOS-App", os: "iOS", screenShareSupported: false }` so no SQL constraint modification is needed.
3. **CORS:** `server.js` allows requests with no `Origin` header (`!origin`), which native React Native `fetch` and `socket.io-client` naturally satisfy.

