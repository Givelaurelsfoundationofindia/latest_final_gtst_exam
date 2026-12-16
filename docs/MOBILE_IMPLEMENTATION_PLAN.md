# GTST+ Mobile App — Phase 0 Implementation Plan

**Target Folder:** `GTST-EXAM-TEST-main/mobile-app/` (independent Expo + React Native + TypeScript workspace)  
**Design & Logic Authority:** Existing GTST+ Student Website (`src/`) and Backend (`backend/`)  
**Backend / Website Mutations:** **Zero** breaking or unsolicited modifications to `src/`, `admin-frontend/`, `backend/`, or SQL schemas.

---

## 1. Target Directory Layout

```text
GTST-EXAM-TEST-main/
├── mobile-app/
│   ├── src/
│   │   ├── assets/                 # logo-gtst.png, app icon/splash assets
│   │   ├── components/
│   │   │   ├── common/             # GTSTHeader, GTSTFooter, SecurityChecklistCard, ExamWaitingRoom
│   │   │   ├── invigilation/       # LiveInvigilationOverlay, ChatDrawer, AudioCallModal, PrivacyModal
│   │   │   └── ui/                 # GTSTButton, GTSTInput, GTSTCard, GTSTModal, GTSTLoader, GTSTAlert, GTSTBadge, GTSTExamTimer, GTSTQuestionCard, GTSTBottomNavigation
│   │   ├── context/                # BrandingContext, AuthContext, SystemCheckContext, ExamContext, MonitoringContext, LiveInvigilationContext
│   │   ├── hooks/                  # useCamera, useMicrophone, useFaceDetection, useFullscreen, useExamRealtime, usePreventBackNavigation
│   │   ├── navigation/             # AppNavigator (React Navigation Native Stack + route guards)
│   │   ├── screens/                # LandingScreen, StudentConfirmScreen, StudentDashboardScreen, SystemCheckScreen, ExamProctoringRulesScreen, ExamScreen, SummaryScreen, SuccessScreen, ProfileScreen, ResultScreen
│   │   ├── services/               # apiClient (failover + timeout), brandingService, examService, liveInvigilationService
│   │   ├── store/                  # storage.ts (SecureStore + AsyncStorage wrappers)
│   │   ├── theme/                  # tokens.ts (exact CSS palette, typography, spacing, radii, shadows)
│   │   ├── types/                  # api.ts, exam.ts, navigation.ts
│   │   └── utils/                  # audioActivity.ts, examClock.ts, faceTracker.ts, proctoringQueue.ts, screenShareSupport.ts, constants.ts
│   ├── plugins/                    # Expo config plugin for Android MediaProjection foreground service & permissions
│   ├── android/                    # Generated via `expo prebuild` (native MediaProjection service + manifest)
│   ├── ios/                        # Generated via `expo prebuild` (macOS/EAS build ready + Info.plist descriptions)
│   ├── test/                       # Jest / Node unit tests for clock, queue, audioActivity, faceTracker, API failover, screen rendering
│   ├── app.json
│   ├── eas.json
│   ├── package.json
│   ├── tsconfig.json
│   ├── .env.example
│   ├── README.md
│   ├── BUILD_ANDROID.md
│   ├── BUILD_IOS.md
│   ├── TESTING_GUIDE.md
│   └── RELEASE_GUIDE.md
└── docs/
    ├── MOBILE_SOURCE_CODE_AUDIT.md
    ├── MOBILE_SCREEN_INVENTORY.md
    ├── MOBILE_FEATURE_MAPPING.md
    ├── MOBILE_API_INVENTORY.md
    ├── MOBILE_DATABASE_DEPENDENCIES.md
    ├── MOBILE_IMPLEMENTATION_PLAN.md
    └── MOBILE_APP_IMPLEMENTATION.md
```

---

## 2. Phased Execution Roadmap

### Phase 1–2: Project Setup, Theme & Shared Core
1. Scaffold `mobile-app/` with Expo SDK 54, React Native 0.81, TypeScript, React Navigation (`@react-navigation/native`, `@react-navigation/native-stack`, `react-native-safe-area-context`, `react-native-screens`).
2. Copy `src/assets/logos/logo-gtst.png` to `mobile-app/src/assets/logos/logo-gtst.png`.
3. Implement `src/theme/tokens.ts` matching `src/index.css` / `src/App.css` exact colors, font sizes, spacing, shadows, and responsive tablet/phone helpers.
4. Build reusable GTST UI primitives (`GTSTButton`, `GTSTInput`, `GTSTCard`, `GTSTHeader`, `GTSTFooter`, `GTSTModal`, `GTSTLoader`, `GTSTAlert`, `GTSTBadge`, `GTSTExamTimer`, `GTSTQuestionCard`, `GTSTBottomNavigation`).
5. Port pure-TS domain utilities (`examClock.ts`, `audioActivity.ts`, `faceTracker.ts`, `proctoringQueue.ts`, `constants.ts`, `screenShareSupport.ts`) and `apiClient.ts` (multi-cloud failover + 15s timeout).

### Phase 3–4: Authentication, Branding, Confirmation, Dashboard, Profile & Results
1. `BrandingContext` (`GET /api/exam/branding`).
2. `AuthContext` (`expo-secure-store` JWT storage, recovery token on login, 30s heartbeat + online/foreground sync, `logout`).
3. Screens: `LandingScreen`, `StudentConfirmScreen`, `StudentDashboardScreen`, `ProfileScreen`, `ResultScreen`, `SuccessScreen`.
4. Navigation guards (`ProtectedRoute`, `SystemCheckRoute`, `ProctoringRoute` equivalents) + hardware back prevention.

### Phase 5: System Check, Rules Video & Complete Examination Workflow
1. `SystemCheckContext` + `useCamera` + `useMicrophone` (metering via `expo-av`/`expo-audio` feeding `audioActivity.ts`) + `useFaceDetection` (frame capture/native detector adapter with honest capability status) + `useFullscreen` (Android `expo-navigation-bar` sticky immersive mode; iOS honest `fullscreenSupported: false`).
2. `SystemCheckScreen`: 5 check rows, 24-bar mic meter, camera preview with 3-2-1 check-in photo capture & upload (`/api/exam/system-check/screenshot`), Terms button, Summary bar, `SecurityChecklistCard`, `POST /api/exam/preflight/system-check`.
3. `ExamProctoringRulesScreen`: `expo-video` anti-skip player (`maxWatchedTime` guard, `1.0x` rate lock, `20s` stall timeout), admin rules from `/api/exam/rules` + `FALLBACK_RULES`, screen-share check, `POST /api/exam/preflight/rules-accepted`.
4. `ExamContext` + `ExamWaitingRoom` + `ExamScreen` + `SummaryScreen`:
   - Server-anchored question & overall exam timers + 20s final-countdown banner.
   - `draftQueue` with `clientSeq` + AsyncStorage pending answer recovery.
   - `clientMutationId` idempotent `Next` / `Skip` / `Save & Submit` + auto-advance on expiry + offline hold/retry.
   - Responsive phone/tablet layout: Subject progress cards, Question card + progress bar + passage + options A–D + status/actions, Proctoring Monitor card (camera/mic 14-bar meter/status pill), Read-only Review modal, Submit Confirm modal.
   - `useExamRealtime` (`socket.io-client` `/proctoring` + `GET /api/exam/session/control-state` polling) handling Warn, Pause, Resume, Force-Submit, Terminate, Session Conflict.

### Phase 6–7: Camera, Mic, Screen Sharing & Admin Monitoring Integration
1. `MonitoringContext` durable `proctoringQueue` + `AppState` (`TAB_SWITCH`/`WINDOW_BLUR`/`TAB_VISIBLE`) + `NetInfo` (`NETWORK_DISCONNECT`/`NETWORK_RECONNECT`), suppressing false focus-loss during active OS permission prompts.
2. `LiveInvigilationContext` + `LiveInvigilationOverlay`:
   - `@livekit/react-native` WebRTC SFU room connection (with safe runtime guard if native WebRTC module is absent in Expo Go).
   - Android native `MediaProjection` Expo config plugin + Kotlin `ExamScreenCaptureService` (`FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION`) + native module bridge matching `docs/android-mediaprojection-spec.md`.
   - iOS ReplayKit evaluation & honest `Screen N/A` / optional broadcast status reporting (`monitoringPlatform: "MOBILE_BROWSER"` + `deviceInfo.platform: "iOS"`).
   - Privacy Notice modal, status pill, Invigilator Chat drawer, 2-way audio call request modal + active call banner.

### Phase 8–12: Testing, Regression, Native Prebuild & Build Guides
1. Unit & integration tests in `mobile-app/test/` (clock, queue, audio analyzer, face tracker, API failover, types/typecheck).
2. Run `expo prebuild` for `android/` (and generate `ios/` project structure where supported) + verify Android Gradle debug/release build locally with installed Android SDK / JDK 17.
3. Run existing regression suites (`npm test`, `npm run lint`, `npm run build` in root, `backend/`, and `admin-frontend/`) to prove zero regression on website, backend, and admin portal.
4. Write `docs/MOBILE_APP_IMPLEMENTATION.md` and `mobile-app/` build/test/release docs.

---

## 3. Identified Platform Constraints & Risk Mitigations

| Risk / Constraint | Mitigation |
|---|---|
| **Android `FLAG_SECURE` vs `MediaProjection`** | Enabling `FLAG_SECURE` causes Android `MediaProjection` to capture black frames of the app itself. Screen-share sessions must avoid blocking self-capture when `MediaProjection` is active, and document this clearly. |
| **OS Permission Dialogs Triggering `AppState` `inactive`/`background`** | Suppress `TAB_SWITCH`/`WINDOW_BLUR` emission while a permission request (`camera`/`mic`/`MediaProjection`) is in flight. |
| **iOS Screen Capture & Fullscreen** | iOS requires a separate ReplayKit Broadcast Upload Extension target + App Group + user-triggered system picker and does not support web Fullscreen API. Report `fullscreenSupported: false` and `screenShareSupported: false` (unless Broadcast Extension is configured), matching existing `preflight.controller.js` logic. |
| **Windows Host for iOS Builds** | Windows cannot run Xcode; generate `eas.json` + complete `BUILD_IOS.md` for macOS / Expo EAS cloud TestFlight & App Store builds, while executing Android Gradle builds directly on this workstation. |
| **Expo Go Compatibility** | LiveKit WebRTC (`@livekit/react-native`), `MediaProjection`, and native audio/camera modules require an **Expo Development Build** (`expo-dev-client`), not Expo Go. Guard native-only imports cleanly so unit tests and static analysis also run cleanly. |

