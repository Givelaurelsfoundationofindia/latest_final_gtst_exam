# iOS Build Guide — GTST+ Mobile

This guide covers building the GTST+ iOS app for iPhone and iPad.

## 1. Platform Requirements

Xcode and iOS local builds require **macOS** (Apple Silicon or Intel). Windows/Linux hosts cannot execute `xcodebuild`, CocoaPods (`pod install`), or `expo prebuild --platform ios` locally—use **EAS Build** (`eas build --platform ios`) from any OS, or run local Xcode builds on a Mac.

## 2. Configuration Overview (`app.json`)

The project is pre-configured for iOS:
- Bundle Identifier: `in.gtstplus.exam` (`ios.bundleIdentifier`)
- Tablet/iPad Support: `ios.supportsTablet: true`
- Camera & Microphone Usage Strings: `NSCameraUsageDescription`, `NSMicrophoneUsageDescription`
- Expo Plugins: `expo-camera`, `expo-secure-store`, `expo-video`, `@livekit/react-native-expo-plugin`

## 3. Building via EAS Build (Any OS)

1. Install EAS CLI and log into your Expo / Apple Developer account:
   ```bash
   npm install -g eas-cli
   eas login
   cd mobile-app
   ```
2. Development / Simulator Build:
   ```bash
   eas build --platform ios --profile development
   ```
3. Internal Ad-Hoc IPA / TestFlight Distribution:
   ```bash
   eas build --platform ios --profile production
   ```

## 4. Local Xcode Build (macOS Only)

1. Set environment variables in `mobile-app/.env`.
2. Install JS dependencies and generate `mobile-app/ios/`:
   ```bash
   cd mobile-app
   npm install --legacy-peer-deps
   npx expo prebuild --platform ios --clean
   ```
3. Install CocoaPods and open workspace:
   ```bash
   cd ios && pod install
   open GTST.xcworkspace
   ```
   Or build/run directly via Expo CLI:
   ```bash
   npx expo run:ios --device
   ```

## 5. Honest iOS Platform Limitations

Per `backend/src/controllers/preflight.controller.js` and `backend/sql/027_live_invigilation_sessions.sql`:
- **Fullscreen Mode:** iOS UIKit apps always occupy the full display (with safe-area insets) and lack a browser Fullscreen API toggle. `useFullscreen` reports `supported: false` on iOS, and preflight sends `fullscreenSupported: false`, which the backend explicitly accepts when configured.
- **Screen Sharing:** iOS requires a standalone ReplayKit Broadcast Upload Extension Xcode target (`RPBroadcastSampleHandler`) with an App Group and Control Center picker. Because no Broadcast Upload Extension target is bundled in this project, `screenShareSupport.ts` honestly reports `supported: false` (`reasonCode: "IOS_BROADCAST_EXTENSION_NOT_CONFIGURED"`) and `monitoringPlatform: "MOBILE_BROWSER"` with `deviceInfo.platform: "iOS"` and `browserInfo.name: "GTST-iOS-App"`, ensuring the iOS app remains cleanly within database constraints (`DESKTOP_WEB | MOBILE_BROWSER | ANDROID_APP`) while LiveKit camera, bidirectional audio, chat, and `AppState` focus monitoring remain active.

