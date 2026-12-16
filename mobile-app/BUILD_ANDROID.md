# Android Build Guide — GTST+ Mobile

This guide covers building the GTST+ Android app locally via Gradle / Expo CLI and in the cloud via EAS Build.

## 1. Prerequisites

- Node.js 20+ (verified on Node `22.23.2`)
- Java Development Kit (JDK 17 recommended; verified with OpenJDK 17)
- Android SDK Platform & Build-Tools + Android Platform-Tools (`adb`)
- `ANDROID_HOME` configured (e.g. `C:\Users\<User>\AppData\Local\Android\Sdk` on Windows or `~/Library/Android/sdk` on macOS)

## 2. Environment Setup

Create `mobile-app/.env`:
```env
EXPO_PUBLIC_API_URL=https://your-backend.example.com
EXPO_PUBLIC_BACKUP_API_URL=NONE
EXPO_PUBLIC_EXAM_NAME=Global Talent Scholarship Test Plus · South India Level
```

> For local testing on Android Emulator against `backend/` running on host port `5000`, set `EXPO_PUBLIC_API_URL=http://10.0.2.2:5000`.

## 3. Generate Native Android Project (`prebuild`)

```bash
cd mobile-app
npx expo prebuild --platform android --clean
```

Verify `android/app/src/main/AndroidManifest.xml` includes:
- `android.permission.CAMERA`
- `android.permission.RECORD_AUDIO`
- `android.permission.FOREGROUND_SERVICE`
- `android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION`
- `io.livekit.reactnative.expo.ANDROID_AUDIO_TYPE="communication"`
- `io.livekit.reactnative.expo.ENABLE_SCREEN_SHARE_SERVICE="true"`

## 4. Local APK Build (Debug / Testing)

Copy `mobile-app/android/gradle.properties.example` to `mobile-app/android/gradle.properties`. The local file is ignored by Git. The generated `mobile-app/android/app/debug.keystore` is also local-only. If it is missing, generate the standard debug key from the project root:

```bash
keytool -genkeypair -v -keystore mobile-app/android/app/debug.keystore -storepass android -alias androiddebugkey -keypass android -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Android Debug,O=Android,C=US"
```

```bash
cd mobile-app/android
./gradlew assembleDebug
```
On Windows PowerShell:
```powershell
$env:ANDROID_HOME="$env:LOCALAPPDATA\Android\Sdk"
cd mobile-app\android
.\gradlew.bat assembleDebug
```

Output APK path:
`mobile-app/android/app/build/outputs/apk/debug/app-debug.apk`

Install onto a connected device or emulator:
```bash
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
```

Start Metro bundler for Development Build:
```bash
cd mobile-app
npx expo start --dev-client
```

## 5. Standalone Release APK & Play Store AAB

### Using Gradle Locally
Configure `GTST_UPLOAD_STORE_FILE`, `GTST_UPLOAD_KEY_ALIAS`, `GTST_UPLOAD_STORE_PASSWORD`, and `GTST_UPLOAD_KEY_PASSWORD` in the ignored local `android/gradle.properties`. Keep the keystore and all signing passwords out of Git:
```bash
cd mobile-app/android
./gradlew assembleRelease   # Standalone APK -> app/build/outputs/apk/release/app-release.apk
./gradlew bundleRelease     # Google Play AAB -> app/build/outputs/bundle/release/app-release.aab
```

### Using EAS Build (Recommended for CI/Release)
```bash
npm install -g eas-cli
eas login
cd mobile-app
eas build --platform android --profile preview     # Standalone APK
eas build --platform android --profile production  # Signed AAB for Google Play
```

## 6. Android-Specific Notes

- **Screen Sharing (`MediaProjection`):** Supported natively on Android via `@livekit/react-native-expo-plugin`. When the system permission dialog appears, `SystemCheckContext.permissionPromptActive` prevents false `TAB_SWITCH`/`WINDOW_BLUR` warnings.
- **Camera Ownership:** On Android, LiveKit WebRTC (`liveKitOwnsCamera`) and `CameraView` cannot open the camera hardware simultaneously. During live exams, LiveKit holds the camera stream and `ExamScreen` renders the `@livekit/react-native` `VideoTrack` thumbnail seamlessly.
- **Immersive Fullscreen:** `expo-navigation-bar` hides the system navigation bar on preflight/exam screens (`ExamSafety` enforces re-entry if exited when `fullscreenRequired` is enabled).

