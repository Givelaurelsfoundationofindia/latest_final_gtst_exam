# Testing & QA Guide — GTST+ Mobile

## 1. Automated Verification Commands

Run inside `mobile-app/`:

```bash
# TypeScript static analysis
npm run typecheck

# Pure logic & resilience unit tests (Node 22+)
npm test
```

What `mobile-app/test/*.test.mjs` covers:
- `examClock.test.mjs`: monotonic countdown anchoring and clock-tamper immunity, `MM:SS` / `HH:MM:SS` formatting.
- `audioActivity.test.mjs`: adaptive microphone noise-floor calibration, speech vs. silence detection, and 3-second digital zero (`no-signal`) detection.
- `faceTracker.test.mjs`: duplicate bounding-box deduplication, minimum area/score filtering, and multi-sample temporal hysteresis (`checking` -> `single` / `multiple` / `none`).
- `proctoringQueue.test.mjs`: AsyncStorage-backed durable event persistence when offline, sequential FIFO flush, and idempotent `clientEventId` delivery.
- `apiClient.test.mjs`: HTTP `502` / `504` multi-cloud failover from `EXPO_PUBLIC_API_URL` to `EXPO_PUBLIC_BACKUP_API_URL`, bearer token header injection, and structured backend `ApiError` parsing (`403 BLOCKED`, etc.).

## 2. Manual End-to-End Device QA Checklist

Before releasing a build, execute these flows on a physical Android device (and iOS device/TestFlight build) connected to a staging backend:

### Authentication & Single-Device Lease
- [ ] Log in with valid 12-digit Aadhaar + `YYYY-MM-DD` DOB; verify navigation to `StudentConfirm`.
- [ ] Log in with wrong Aadhaar/DOB; confirm exact backend error notice appears.
- [ ] Log in on a second device/browser while first session is active; confirm backend single-device protection triggers and session conflict notices work cleanly.
- [ ] Force-close and reopen the app; verify SecureStore restores the session without requiring re-login unless JWT expired.

### Dashboard & Instructions
- [ ] Confirm 9 exam instructions reflect live `GET /api/exam/info` duration/questions/marks.
- [ ] Verify "Start Examination" stays disabled until the agreement checkbox is checked.
- [ ] Verify already-submitted accounts display "View Completion" instead of starting a new attempt.

### System Checks & Proctoring Rules
- [ ] Verify Camera preview, 24-bar Microphone meter (`Speak to Test` -> `Sound Detected`), Face Recognition (0 vs 1 vs 2 faces), and Android Immersive Fullscreen (or iOS `Unsupported` notice).
- [ ] Accept Terms & Conditions -> verify 3-2-1 countdown overlay -> check-in photo preview -> `uploadSystemCheckScreenshot` confirms save.
- [ ] On `ExamProctoringRules`, verify admin rules load, video plays with sound, fast-forward/scrubbing past watched range snaps back, playback rate locks at `1.0x`, and "Continue to Exam →" unlocks only after full completion.

### Live Exam & Resilience
- [ ] Answer options select cleanly; Draft status transitions `Saving answer…` -> `Answer saved.`.
- [ ] "Clear answer" clears selection; "Skip" works only when unanswered; "Next" shows prompt if nothing selected.
- [ ] Turn Airplane Mode ON mid-question -> verify offline banner, answer queuing, and automatic flush + `NETWORK_RECONNECT` log when network returns.
- [ ] Background the app (Home/Recent Apps) -> confirm `Violation Detected` modal and violation recorded in Admin Portal; also confirm triggering Android OS Screen Share permission dialog does **not** falsely log a focus-loss violation.
- [ ] Test Admin Portal realtime actions (`Warn`, `Pause`, `Resume`, `Force Submit`, `Terminate`) + LiveKit camera preview, two-way audio call banner, and in-exam chat overlay.

### Post-Exam & Profile
- [ ] Review Modal opens read-only status grid; "Submit the Exam" updates Summary / Success screen with IST submission time.
- [ ] Profile & Result screens show unpublished notice until admin publishes results, then render score breakdown accurately.

