# GTST+ Android Native Screen Sharing Implementation Guide (`MediaProjection` + LiveKit Android SDK)

## Overview

Web browsers on iOS (Safari, Chrome, Edge) do not expose `navigator.mediaDevices.getDisplayMedia()`, and Android mobile browsers do not reliably capture background applications or full system screens during online examinations. Therefore, mobile web clients honestly classify screen capture as `UNAVAILABLE` and keep webcam proctoring active without penalizing the student.

For official mobile app delivery on Android phones and tablets, full-device screen sharing is supported via Android's `MediaProjectionManager` combined with a foreground service (`FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION`) and the official LiveKit Android SDK (`io.livekit:livekit-android`).

## Architecture Reuse (No Backend Token/Room Rewrite Required)

The native Android exam client reuses the **exact same backend endpoints, room topology, participant identity, and PostgreSQL schema**:

1. **Authentication**: Student logs in using existing `POST /api/auth/login` (hall ticket / DOB / registration JWT).
2. **Room & Token Issuance**:
   - Call `POST /api/live-invigilation/sessions/token` with:
     ```json
     {
       "privacyNoticeAccepted": true,
       "cameraPermission": "GRANTED",
       "microphonePermission": "PROMPT",
       "screenSharePermission": "GRANTED",
       "deviceInfo": {
         "platform": "Android",
         "mobile": true,
         "deviceType": "android-app",
         "screenWidth": 1080,
         "screenHeight": 2400
       },
       "browserInfo": {
         "name": "GTST-Android-App",
         "os": "Android",
         "screenShareSupported": true
       }
     }
     ```
   - Backend issues a scoped LiveKit JWT (`identity = student:<candidateId>`, room `gtst_invig_<exam>_c<class>_<slot>_s<shard>`) with `canPublishSources = ["camera", "screen_share"]` and `canSubscribe = false`.
3. **Track Sources**:
   - Front webcam publishes `Track.Source.CAMERA` (existing tile).
   - `MediaProjection` screencast publishes `Track.Source.SCREEN_SHARE` inside the **same `Room`**.
   - Existing GTST+ Admin Dashboard (`LiveInvigilationPage.tsx`) automatically detects and displays both streams side-by-side.

## Android Manifest & Foreground Service Requirements (Android 10–15 / API 29–35)

```xml
<uses-permission android:name="android.permission.CAMERA" />
<uses-permission android:name="android.permission.RECORD_AUDIO" />
<uses-permission android:name="android.permission.INTERNET" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION" />

<application ...>
    <service
        android:name=".proctoring.ExamScreenCaptureService"
        android:enabled="true"
        android:exported="false"
        android:foregroundServiceType="mediaProjection" />
</application>
```

> **Android 14+ (API 34+) Requirement**: The foreground service **MUST** invoke `startForeground(notificationId, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)` *after* receiving `RESULT_OK` from `MediaProjectionManager.createScreenCaptureIntent()` and *before* calling `room.localParticipant.setScreenShareEnabled(true, intent)`.

## Kotlin Reference Implementation

### 1. Explicit Consent & System Capture Prompt (Activity / ViewModel)

```kotlin
class ExamProctoringViewModel(
    private val liveInvigilationApi: LiveInvigilationApi
) : ViewModel() {

    lateinit var room: Room
    private var liveSessionId: String? = null

    fun createMediaProjectionIntent(context: Context): Intent {
        val manager = context.getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        return manager.createScreenCaptureIntent()
    }

    fun onScreenShareConsentResult(
        context: Context,
        resultCode: Int,
        resultData: Intent?
    ) {
        if (resultCode != Activity.RESULT_OK || resultData == null) {
            reportScreenShareState("DENIED", "DENIED", "android_projection_denied")
            return
        }

        // Start foreground service first (required on Android 10–15)
        ExamScreenCaptureService.start(context)

        viewModelScope.launch {
            try {
                val enabled = room.localParticipant.setScreenShareEnabled(
                    enabled = true,
                    screenCaptureParams = ScreenCaptureParams(mediaProjectionPermissionResultData = resultData)
                )
                if (enabled) {
                    reportScreenShareState("ACTIVE", "GRANTED", null)
                } else {
                    reportScreenShareState("STOPPED", "PROMPT", "capture_not_started")
                }
            } catch (e: Exception) {
                reportScreenShareState("ERROR", "PROMPT", e.javaClass.simpleName)
            }
        }
    }

    private fun reportScreenShareState(status: String, permissionStatus: String, reason: String?) {
        val sessionId = liveSessionId ?: return
        viewModelScope.launch {
            liveInvigilationApi.postScreenShareEvent(
                liveSessionId = sessionId,
                status = status,
                permissionStatus = permissionStatus,
                stopReason = reason
            )
        }
    }
}
```

### 2. Foreground Service & System Revocation Callback

Android allows the user (or OS) to stop `MediaProjection` via the notification shade or status bar chip. Register `MediaProjection.Callback.onStop()` (wired internally by LiveKit Android SDK `ScreenCapturer` or via `TrackUnpublished` room event) and emit `status = "STOPPED"` with `stopReason = "android_system_stopped"`:

```kotlin
room.events.collect { event ->
    when (event) {
        is RoomEvent.TrackUnpublished -> {
            if (event.publication.source == Track.Source.SCREEN_SHARE && event.participant == room.localParticipant) {
                ExamScreenCaptureService.stop(appContext)
                reportScreenShareState("STOPPED", "GRANTED", "android_system_stopped")
            }
        }
        is RoomEvent.Reconnecting -> {
            if (isScreenSharing) reportScreenShareState("INTERRUPTED", "GRANTED", "network_reconnecting")
        }
        is RoomEvent.Reconnected -> {
            val active = room.localParticipant.getTrackPublication(Track.Source.SCREEN_SHARE)?.track != null
            reportScreenShareState(if (active) "ACTIVE" else "STOPPED", "GRANTED", if (active) "reconnected" else "lost_during_reconnect")
        }
    }
}
```

### 3. Single-App vs Entire-Screen on Android 14+

Android 14 introduces an OS picker option ("Share a single app" vs "Share entire screen").
- When reporting `browserInfo` / capture state, examine `ActivityManager` / projection callback availability cleanly without using reflection or undocumented APIs.
- Inform candidates in the pre-exam dialog to choose **"Entire screen"** so background app switches remain visible to invigilators.

### 4. WebView JS Bridge Contract (`window.GTSTAndroidBridge`)

When the GTST+ web portal runs inside an Android WebView container hosting native `MediaProjection`, expose `window.GTSTAndroidBridge` before loading `/system-check` and `/exam`. The student portal consumes this interface via `src/utils/androidProctoringBridge.js`:

- `window.GTSTAndroidBridge.isNativeApp(): boolean` — Returns `true` so `detectDeviceAndBrowser()` classifies `monitoringPlatform = "ANDROID_APP"`.
- `window.GTSTAndroidBridge.getCapabilities(): string` — JSON `{ mediaProjectionSupported, cameraSupported, microphoneSupported, appVersion, sdkInt }`.
- `window.GTSTAndroidBridge.requestMediaProjection(contextJson): Promise<string> | string` — Launches the Android `MediaProjectionManager` OS consent dialog and returns JSON `{ granted, status, reasonCode }`.
- `window.GTSTAndroidBridge.stopMediaProjection(): Promise<void> | void` — Stops active screen projection cleanly on exit/submit.
- Native state events: dispatch `window.dispatchEvent(new CustomEvent('gtst:android-media-projection', { detail: { status, reason, timestamp } }))` whenever projection starts, stops, or is revoked by Android (`INTERRUPTED` / `STOPPED` / `ACTIVE`).

### 5. Gradle Dependency

```kotlin
dependencies {
    implementation("io.livekit:livekit-android:2.x")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")
}
```

