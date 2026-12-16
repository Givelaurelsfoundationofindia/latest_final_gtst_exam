import { Platform, Dimensions, NativeModules } from 'react-native';

export type MonitoringPlatform = 'DESKTOP_WEB' | 'MOBILE_BROWSER' | 'ANDROID_APP';

export interface MobileCapabilityReport {
  supported: boolean;
  monitoringPlatform: MonitoringPlatform;
  platformGroup: 'android-app' | 'ios-app';
  reasonCode: string;
  reason: string;
  capabilities: {
    getUserMedia: boolean;
    getDisplayMedia: boolean;
    visibilityState: boolean;
    fullscreenEnabled: boolean;
    secureContext: boolean;
    androidMediaProjection: boolean;
  };
  deviceInfo: {
    platform: string;
    mobile: boolean;
    deviceType: string;
    monitoringPlatform: MonitoringPlatform;
    screenWidth: number;
    screenHeight: number;
    language: string;
  };
  browserInfo: {
    name: string;
    os: string;
    screenShareSupported: boolean;
    reason: string;
  };
}

export function isLiveKitNativeAvailable(): boolean {
  try {
    const webrtcModule = (NativeModules as any)?.WebRTCModule;
    return Boolean(webrtcModule);
  } catch {
    return false;
  }
}

/**
 * Evaluates native screen capture & monitoring capabilities cleanly for Android vs iOS.
 * - Android Dev Build (LiveKit WebRTC + MediaProjection foreground service linked):
 *   reports `supported: true`, `monitoringPlatform: 'ANDROID_APP'`.
 * - iOS: ReplayKit Broadcast Upload Extension requires a separate Xcode extension target &
 *   Control Center picker flow; reports `supported: false` and `monitoringPlatform: 'MOBILE_BROWSER'`
 *   (matching DB check constraint `DESKTOP_WEB | MOBILE_BROWSER | ANDROID_APP`) with
 *   `deviceInfo.platform: 'iOS'`, `browserInfo.name: 'GTST-iOS-App'`.
 */
export function getMobileScreenShareCapability(hasAndroidMediaProjection?: boolean): MobileCapabilityReport {
  const { width, height } = Dimensions.get('window');
  const isTablet = Math.min(width, height) >= 600;
  const androidProjectionAvailable =
    Platform.OS === 'android' &&
    Boolean(hasAndroidMediaProjection ?? isLiveKitNativeAvailable());

  if (Platform.OS === 'android') {
    return {
      supported: androidProjectionAvailable,
      monitoringPlatform: 'ANDROID_APP',
      platformGroup: 'android-app',
      reasonCode: androidProjectionAvailable ? 'ANDROID_NATIVE_MEDIAPROJECTION' : 'ANDROID_MEDIAPROJECTION_DEV_BUILD_REQUIRED',
      reason: androidProjectionAvailable
        ? 'Android native screen capture (MediaProjection) is supported.'
        : 'Screen sharing is not available on this device. Camera, microphone, and app-focus monitoring remain active.',
      capabilities: {
        getUserMedia: true,
        getDisplayMedia: false,
        visibilityState: true,
        fullscreenEnabled: true,
        secureContext: true,
        androidMediaProjection: androidProjectionAvailable,
      },
      deviceInfo: {
        platform: 'Android',
        mobile: true,
        deviceType: isTablet ? 'tablet' : 'android-app',
        monitoringPlatform: 'ANDROID_APP',
        screenWidth: Math.round(width),
        screenHeight: Math.round(height),
        language: 'en',
      },
      browserInfo: {
        name: 'GTST-Android-App',
        os: 'Android',
        screenShareSupported: androidProjectionAvailable,
        reason: androidProjectionAvailable ? 'ANDROID_NATIVE_MEDIAPROJECTION' : 'ANDROID_MEDIAPROJECTION_DEV_BUILD_REQUIRED',
      },
    };
  }

  return {
    supported: false,
    monitoringPlatform: 'MOBILE_BROWSER',
    platformGroup: 'ios-app',
    reasonCode: 'IOS_REPLAYKIT_UNAVAILABLE',
    reason: 'Full-device screen capture is unavailable on iOS without a ReplayKit Broadcast Extension. Camera, microphone, and app-focus monitoring remain active.',
    capabilities: {
      getUserMedia: true,
      getDisplayMedia: false,
      visibilityState: false,
      fullscreenEnabled: false,
      secureContext: true,
      androidMediaProjection: false,
    },
    deviceInfo: {
      platform: 'iOS',
      mobile: true,
      deviceType: isTablet ? 'tablet' : 'mobile',
      monitoringPlatform: 'MOBILE_BROWSER',
      screenWidth: Math.round(width),
      screenHeight: Math.round(height),
      language: 'en',
    },
    browserInfo: {
      name: 'GTST-iOS-App',
      os: 'iOS',
      screenShareSupported: false,
      reason: 'IOS_REPLAYKIT_UNAVAILABLE',
    },
  };
}

export function mapConnectionQualityValue(quality: unknown): 'UNKNOWN' | 'EXCELLENT' | 'GOOD' | 'POOR' | 'LOST' {
  const q = String(quality || '').trim().toLowerCase();
  if (q === 'excellent') return 'EXCELLENT';
  if (q === 'good') return 'GOOD';
  if (q === 'poor') return 'POOR';
  if (q === 'lost') return 'LOST';
  return 'UNKNOWN';
}
