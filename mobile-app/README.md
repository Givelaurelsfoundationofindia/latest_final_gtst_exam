# GTST+ Mobile Application (Android & iOS)

React Native + Expo Development Build mobile client for the **GTST+ Examination System**.

The existing GTST+ student website (`src/`) is the single source of truth for branding, workflows, proctoring gates, and API contracts. This mobile app connects directly to the existing Express + PostgreSQL/Supabase backend (`backend/`) and supports side-by-side live invigilation in the existing Admin Portal (`admin-frontend/`).

## Technology Stack

- **Framework:** React Native `0.81.5`, React `19.1.0`, Expo SDK `54` (`expo-dev-client`), TypeScript `5.9`
- **Navigation:** `@react-navigation/native` + `@react-navigation/native-stack`
- **Storage & Connectivity:** `expo-secure-store` (JWT + credentials protection), `@react-native-async-storage/async-storage` (offline answer drafts, proctoring queue, privacy consent, gates), `@react-native-community/netinfo`
- **Hardware & Media:**
  - `expo-camera` (`CameraView` for verification & check-in photo capture)
  - `expo-av` (metering-based microphone level & signal classifier)
  - `expo-video` (`VideoView` with linear playback & seek/speed restrictions for proctoring rules video)
  - `expo-navigation-bar` (Android immersive fullscreen mode)
  - `expo-keep-awake` (prevents screen lock during active exam screens)
  - `@react-native-ml-kit/face-detection` (on-device single/multi/no-face detection)
- **Realtime & Live Invigilation:**
  - `socket.io-client` (`/proctoring` namespace for Warn, Pause, Resume, Force-Submit, Terminate, Session Conflict)
  - `@livekit/react-native` + `@livekit/react-native-webrtc` + `livekit-client` (WebRTC camera publish, bidirectional audio calls, Android `MediaProjection` screen sharing)

> **Important:** Because this app uses native modules (`@livekit/react-native`, `@livekit/react-native-webrtc`, `@react-native-ml-kit/face-detection`), it requires an **Expo Development Build** or standalone native build—it cannot run live WebRTC or ML Kit features inside Expo Go.

## Folder Structure

```text
mobile-app/
├── src/
│   ├── assets/logos/           # Official GTST+ logo (copied from src/assets/logos/)
│   ├── components/
│   │   ├── common/             # GTSTHeader, GTSTFooter, ExamSafety, SecurityChecklistCard, ExamWaitingRoom
│   │   ├── invigilation/       # LiveInvigilationOverlay (video badge, chat modal, privacy modal, call banner)
│   │   └── ui/                 # GTSTButton, GTSTInput, GTSTCard, GTSTBadge, GTSTModal, GTSTAlert, GTSTLoader, GTSTExamTimer, GTSTQuestionCard, GTSTBottomNavigation
│   ├── context/                # BrandingContext, AuthContext, SystemCheckContext, ExamContext, MonitoringContext, LiveInvigilationContext
│   ├── hooks/                  # useCamera, useMicrophone, useFaceDetection, useFullscreen, usePreventBackNavigation, useExamRealtime
│   ├── navigation/             # AppNavigator (gated forward-only navigation stack)
│   ├── screens/                # All 10 student screens matching src/pages/*
│   ├── services/               # apiClient (multi-cloud failover), brandingService, examService, liveInvigilationService
│   ├── store/                  # SecureStore + AsyncStorage persistence
│   ├── theme/                  # Exact GTST+ design tokens (COLORS, RADII, SPACING, FONTS, SHADOWS)
│   ├── types/                  # TypeScript API & state contracts
│   └── utils/                  # constants, examClock, audioActivity, faceTracker, proctoringQueue, screenShareSupport
├── test/                       # Node unit tests (`npm test`)
├── android/                    # Generated via `npx expo prebuild`
├── app.json                    # Expo config + permissions + LiveKit Expo plugin
├── eas.json                    # EAS Build profiles (development, preview, production)
├── index.ts                    # Entry point with LiveKit `registerGlobals()`
├── .env.example                # Environment variables template
├── BUILD_ANDROID.md
├── BUILD_IOS.md
├── TESTING_GUIDE.md
└── RELEASE_GUIDE.md
```

## Quick Start

1. Copy `.env.example` to `.env`:
   ```bash
   cp .env.example .env
   ```
   Configure:
   - `EXPO_PUBLIC_API_URL` (for Android Emulator pointing to localhost backend: `http://10.0.2.2:5000`; for physical device/production: your HTTPS API origin)
   - `EXPO_PUBLIC_BACKUP_API_URL` (optional secondary URL, or `NONE`)
   - `EXPO_PUBLIC_EXAM_NAME` (fallback exam title)

2. Install dependencies:
   ```bash
   npm install --legacy-peer-deps
   ```

3. Run static verification & unit tests:
   ```bash
   npm run typecheck
   npm test
   ```

4. Run Development Build on Android (requires Android SDK / emulator or USB debugging device):
   ```bash
   npx expo prebuild --clean
   npx expo run:android
   ```

See [BUILD_ANDROID.md](./BUILD_ANDROID.md), [BUILD_IOS.md](./BUILD_IOS.md), [TESTING_GUIDE.md](./TESTING_GUIDE.md), and [RELEASE_GUIDE.md](./RELEASE_GUIDE.md) for full instructions.

