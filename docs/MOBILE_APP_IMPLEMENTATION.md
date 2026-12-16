# GTST+ Mobile Application Implementation Report

## 1. Architecture & Isolation Summary

The **GTST+** React Native + Expo mobile application lives cleanly inside `mobile-app/` without modifying existing website files (`src/`, `public/`), backend (`backend/`), admin frontend (`admin-frontend/`), or database schemas (`backend/sql/`).

- **Framework:** React Native `0.81.5`, React `19.1.0`, Expo SDK `54` (`expo-dev-client`), TypeScript `5.9`
- **Navigation:** `@react-navigation/native` + `@react-navigation/native-stack` (`AppNavigator.tsx`)
- **Design Reference:** Colors, spacing, radii, typography, card borders, header/footer layout, exam instructions, error wording, and workflows mirror `src/index.css`, `src/App.css`, and `src/pages/*.jsx`.

### Why Zero Backend or Schema Changes Were Needed
- `backend/src/server.js` allows requests with no `Origin` header (`!origin`), enabling native mobile `fetch` and `socket.io-client` connections.
- `backend/src/controllers/preflight.controller.js` already accepts `fullscreenSupported: false` (for iOS) and `screenShareSupported: false` (for iOS).
- `backend/sql/027_live_invigilation_sessions.sql` constrains `monitoring_platform` to `'DESKTOP_WEB'`, `'MOBILE_BROWSER'`, `'ANDROID_APP'`:
  - **Android build:** reports `monitoringPlatform: 'ANDROID_APP'` and `screenShareSupported: true` via Android `MediaProjection`.
  - **iOS build:** reports `monitoringPlatform: 'MOBILE_BROWSER'` with `deviceInfo.platform: 'iOS'`, `browserInfo.name: 'GTST-iOS-App'`, `screenShareSupported: false` (honest reporting since no ReplayKit Broadcast Upload Extension target is bundled).

---

## 2. Module & Screen Parity Checklist

### Reusable Design-System Components (`mobile-app/src/components/`)
- `ui/`: `GTSTButton`, `GTSTInput`, `GTSTCard`, `GTSTBadge`, `GTSTModal`, `GTSTAlert`, `GTSTLoader`, `GTSTExamTimer`, `GTSTQuestionCard`, `GTSTBottomNavigation`
- `common/`: `GTSTHeader`, `GTSTFooter`, `ExamSafety`, `SecurityChecklistCard`, `ExamWaitingRoom`
- `invigilation/`: `LiveInvigilationOverlay`

### Screen-by-Screen Mapping (`mobile-app/src/screens/`)
| Website Page (`src/pages/`) | Mobile Screen (`mobile-app/src/screens/`) | Preserved Parity |
|---|---|---|
| `Landing.jsx` | `LandingScreen.tsx` | 12-digit masked Aadhaar + `YYYY-MM-DD` DOB form, multi-cloud failover `apiClient`, single-device session lease |
| `StudentConfirmPage.jsx` | `StudentConfirmScreen.tsx` | 5-field identity verification grid (`Student Name`, `Registration ID`, `Hall Ticket Number`, `Class`, `Exam Date`), coordinator notice |
| `StudentDashboardPage.jsx` | `StudentDashboardScreen.tsx` | Dynamic 9 examination instructions from `GET /api/exam/info`, completion check (`fetchMyResult`), agreement gate, subject pattern breakdown |
| `SystemCheckPage.jsx` | `SystemCheckScreen.tsx` | Camera (`expo-camera`), 24-bar microphone level meter (`expo-av` + `audioActivity`), Android immersive fullscreen / iOS honest unsupported (`useFullscreen`), ML Kit face detection (`useFaceDetection` + `faceTracker`), 3-2-1 countdown check-in photo capture & upload, Terms gate, `SecurityChecklistCard` |
| `ExamProctoringRulesPage.jsx` | `ExamProctoringRulesScreen.tsx` | Admin-managed proctoring rules + `FALLBACK_RULES`, `expo-video` rules video with seek-ahead prevention & `1.0x` rate lock + `20s` stall guard, `10s` `RULES` presence ping, screen-share check |
| `ExamPage.jsx` | `ExamScreen.tsx` | Dual monotonic server-anchored timers, `20s` final warning banner, forward-only `GTSTQuestionCard`, draft queue (`clientSeq`) + offline recovery, idempotent advance (`clientMutationId`), read-only Review modal, Socket.IO `/proctoring` + `control-state` polling (`Warn`, `Pause`, `Resume`, `Force Submit`, `Terminate`, `MULTIPLE_SESSION`), `AppState` focus monitoring, LiveKit video/audio/Android `MediaProjection` + chat/privacy modals |
| `SummaryPage.jsx` | `SummaryScreen.tsx` | Section-wise attempted/unattempted progress table, confirmation modal, submission finalization + auto-submit handling |
| `SuccessPage.jsx` | `SuccessScreen.tsx` | Server confirmation check (`fetchMyResult`), IST submission time, attempted count, Result Status & official portal actions |
| `ProfilePage.jsx` | `ProfileScreen.tsx` | Full registration profile grid + Result Status navigation |
| `ResultPage.jsx` | `ResultScreen.tsx` | Server-gated score & stats when published, unpublished/unsubmitted notices otherwise |

---

## 3. Native Permissions & Device Integration

- **Secure Token Storage:** JWT + student session stored in `expo-secure-store`; offline drafts, proctoring event queue, installation ID, and privacy acceptance stored in `@react-native-async-storage/async-storage`.
- **Android Manifest (`mobile-app/android/app/src/main/AndroidManifest.xml`):**
  - `android.permission.CAMERA`
  - `android.permission.RECORD_AUDIO`
  - `android.permission.INTERNET`
  - `android.permission.ACCESS_NETWORK_STATE`
  - `android.permission.FOREGROUND_SERVICE`
  - `android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION`
  - `@livekit/react-native-expo-plugin` metadata (`ANDROID_AUDIO_TYPE="communication"`, `ENABLE_SCREEN_SHARE_SERVICE="true"`)
- **Camera Hardware Coordination:** When LiveKit publishes video during an active exam on Android (`liveKitOwnsCamera`), `ExamScreen` displays LiveKit's `VideoTrack` thumbnail and pauses duplicate `expo-camera` capture to prevent camera hardware contention.
- **OS Dialog Focus Suppression:** `SystemCheckContext.permissionPromptActive` suppresses false `TAB_SWITCH`/`WINDOW_BLUR` violation reports during Android `MediaProjection` / system permission dialogs.

---

## 4. Verification & Build Results

### Mobile App Checks (Run after final edits)
- `mobile-app` TypeScript (`npm run typecheck` -> `tsc --noEmit`): **Passed (0 errors)**
- `mobile-app` Unit Tests (`npm test` -> `node --experimental-strip-types --test test/*.test.mjs`): **9 / 9 Passed (0 failed, 0 skipped)**
  - `examClock.test.mjs` (2 tests)
  - `audioActivity.test.mjs` (2 tests)
  - `faceTracker.test.mjs` (2 tests)
  - `proctoringQueue.test.mjs` (1 test)
  - `apiClient.test.mjs` (2 tests)

### Android Build Output
- `npx expo prebuild --clean --no-install`: **Succeeded** (generated `mobile-app/android/` with all permissions & autolinking)
- Gradle Release APK (`assembleRelease` for `arm64-v8a` with `gradle.properties` tuned to `-Xmx1400m`): **BUILD SUCCESSFUL** (`835 actionable tasks`)
- **Generated APK Artifact:**
  - `mobile-app/android/app/build/outputs/apk/release/app-release.apk` (`68.42 MB`, signed with Android debug keystore per standard template)

> **Environment Note Before Running APK:** Because `mobile-app/.env` was not present during the build (to avoid baking environment-specific URLs or unverified endpoints into the repository), copy `mobile-app/.env.example` to `mobile-app/.env`, set `EXPO_PUBLIC_API_URL`, and either re-run `assembleRelease` so the API URL is baked into the standalone bundle, or run with `npx expo start --dev-client`.

### iOS Prebuild / Build Status on This Windows Host
- `npx expo prebuild --platform ios` cannot execute on Windows (`Skipping generating the iOS native project files. Run npx expo prebuild again from macOS or Linux to generate the iOS project.`). Full macOS Xcode and EAS Build instructions are documented in `mobile-app/BUILD_IOS.md`.

### Existing Repository Regression Checks (Unmodified Web, Backend, Admin)
- Root student website (`GTST-EXAM-TEST-main`): `npm test` (**47 / 47 passed**), `npm run lint` (0 errors, 12 warnings), `npm run build` (**Succeeded**)
- Backend (`backend/`): `npm test` (**113 passed, 0 failed, 13 skipped** Postgres tests), `npm run check` (**Passed**)
- Admin Frontend (`admin-frontend/`): `npm run typecheck` (**Passed**), `npm run lint` (0 errors, 22 warnings), `npm run build` (**Succeeded**)
