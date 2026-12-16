/**
 * Device, browser feature-detection, monitoring platform, and LiveKit screen-sharing
 * capability utilities.
 *
 * Detects concrete W3C browser capabilities (`getUserMedia`, `getDisplayMedia`,
 * `visibilityState`, `fullscreenEnabled`, `isSecureContext`) plus runtime mobile/native
 * signals instead of relying on user-agent detection alone. Explicitly separates
 * `DESKTOP_WEB`, `MOBILE_BROWSER` (Android Chrome / iOS Safari), and `ANDROID_APP`
 * (`MediaProjection` native bridge) without penalizing mobile web users for missing
 * screen-capture support.
 */

import { isAndroidNativeApp, getAndroidNativeCapabilities } from "./androidProctoringBridge.js";

function parseBrowserName(userAgent = "") {
  const ua = String(userAgent || "");
  if (/EdgA|EdgiOS|Edg\//i.test(ua)) return "Edge";
  if (/OPR\/|Opera/i.test(ua)) return "Opera";
  if (/SamsungBrowser/i.test(ua)) return "Samsung Internet";
  if (/FxiOS|Firefox\//i.test(ua)) return "Firefox";
  if (/CriOS|Chrome\//i.test(ua) && !/Edg|OPR|SamsungBrowser/i.test(ua)) return "Chrome";
  if (/Safari\//i.test(ua) && !/Chrome|CriOS|FxiOS|Edg|OPR|Android/i.test(ua)) return "Safari";
  return "Unknown";
}

function parseOperatingSystem(userAgent = "", maxTouchPoints = 0) {
  const ua = String(userAgent || "");
  if (/iPhone|iPad|iPod/i.test(ua)) return "iOS";
  if (/Macintosh/i.test(ua) && Number(maxTouchPoints) > 1) return "iOS";
  if (/Android/i.test(ua)) return "Android";
  if (/Windows/i.test(ua)) return "Windows";
  if (/Mac OS X|Macintosh/i.test(ua)) return "macOS";
  if (/CrOS/i.test(ua)) return "ChromeOS";
  if (/Linux|X11/i.test(ua)) return "Linux";
  return "Unknown";
}

/**
 * Probe concrete browser capabilities via feature detection rather than UA strings.
 */
export function detectBrowserCapabilities(navOverride, docOverride, winOverride, locationOverride) {
  const nav =
    navOverride !== undefined
      ? navOverride
      : typeof navigator !== "undefined"
        ? navigator
        : {};
  const doc =
    docOverride !== undefined
      ? docOverride
      : typeof document !== "undefined"
        ? document
        : null;
  const win =
    winOverride !== undefined
      ? winOverride
      : typeof window !== "undefined"
        ? window
        : null;
  const loc =
    locationOverride !== undefined
      ? locationOverride
      : win?.location
        ? win.location
        : {};

  const protocol = String(loc?.protocol || "").toLowerCase();
  const hostname = String(loc?.hostname || "").toLowerCase();
  const secureContext =
    winOverride !== undefined || locationOverride !== undefined
      ? win?.isSecureContext !== false && (protocol !== "http:" || hostname === "localhost" || hostname === "127.0.0.1")
      : typeof window !== "undefined"
        ? window.isSecureContext !== false
        : true;

  const docEl = doc?.documentElement || null;
  const fullscreenEnabled = Boolean(
    doc &&
      (typeof docEl?.requestFullscreen === "function" || typeof docEl?.webkitRequestFullscreen === "function") &&
      doc.fullscreenEnabled !== false &&
      doc.webkitFullscreenEnabled !== false
  );

  const coarsePointer = Boolean(win?.matchMedia?.("(pointer: coarse)")?.matches);
  const touchCapable = Number(nav?.maxTouchPoints || 0) > 0;
  const nativeBridge = getAndroidNativeCapabilities(win);

  return {
    getUserMedia: typeof nav?.mediaDevices?.getUserMedia === "function",
    getDisplayMedia: typeof nav?.mediaDevices?.getDisplayMedia === "function",
    visibilityState: typeof doc?.visibilityState === "string",
    fullscreenEnabled,
    secureContext,
    coarsePointer,
    touchCapable,
    androidNativeApp: nativeBridge.available,
    androidMediaProjection: Boolean(nativeBridge.available && nativeBridge.mediaProjectionSupported)
  };
}

/**
 * Extract sanitized device and browser metadata for audit & debugging logs.
 * Accepts optional navigator/screen/document/window overrides for Node tests.
 */
export function detectDeviceAndBrowser(navOverride, screenOverride, docOverride, winOverride, locationOverride) {
  const nav =
    navOverride !== undefined
      ? navOverride
      : typeof navigator !== "undefined"
        ? navigator
        : {};
  const scr =
    screenOverride !== undefined
      ? screenOverride
      : typeof window !== "undefined" && window.screen
        ? window.screen
        : {};

  const ua = String(nav?.userAgent || "");
  const platform = String(nav?.platform || "");
  const maxTouchPoints = Number(nav?.maxTouchPoints || 0);
  const os = parseOperatingSystem(ua, maxTouchPoints);
  const browserName = parseBrowserName(ua);
  const capabilities = detectBrowserCapabilities(navOverride, docOverride, winOverride, locationOverride);

  const screenWidth = Number(scr?.width) || 0;
  const hasNativeAndroid = isAndroidNativeApp(winOverride);
  const isMobileFormFactor =
    hasNativeAndroid ||
    os === "Android" ||
    os === "iOS" ||
    /Mobi|Mobile|Tablet|iPad/i.test(ua) ||
    (capabilities.coarsePointer && capabilities.touchCapable && (!screenWidth || screenWidth <= 1024));

  const monitoringPlatform = hasNativeAndroid
    ? "ANDROID_APP"
    : isMobileFormFactor
      ? "MOBILE_BROWSER"
      : "DESKTOP_WEB";

  const deviceType = hasNativeAndroid
    ? "android-app"
    : isMobileFormFactor
      ? (/iPad|Tablet/i.test(ua) || (screenWidth >= 700 && capabilities.touchCapable) ? "tablet" : "mobile")
      : "desktop";

  return {
    monitoringPlatform,
    capabilities: {
      getUserMedia: capabilities.getUserMedia,
      getDisplayMedia: capabilities.getDisplayMedia,
      visibilityState: capabilities.visibilityState,
      fullscreenEnabled: capabilities.fullscreenEnabled,
      secureContext: capabilities.secureContext,
      androidMediaProjection: capabilities.androidMediaProjection
    },
    deviceInfo: {
      platform: platform || os,
      mobile: isMobileFormFactor,
      deviceType,
      monitoringPlatform,
      screenWidth,
      screenHeight: Number(scr?.height) || 0,
      language: String(nav?.language || "en"),
      hardwareConcurrency: Number(nav?.hardwareConcurrency) || 0
    },
    browserInfo: {
      name: hasNativeAndroid ? "GTST-Android-App" : browserName,
      os,
      userAgent: ua.slice(0, 200),
      screenShareSupported: monitoringPlatform === "ANDROID_APP"
        ? capabilities.androidMediaProjection
        : monitoringPlatform === "DESKTOP_WEB" && capabilities.getDisplayMedia && capabilities.secureContext
    }
  };
}

/**
 * Evaluate screen-sharing availability separately for Desktop Web, Mobile Browser (Android/iOS),
 * and Android Native App (`MediaProjection`), prioritizing actual browser APIs over UA strings.
 */
export function getScreenShareCapability(navOverride, screenOverride, locationOverride, docOverride, winOverride) {
  const { monitoringPlatform, capabilities, deviceInfo, browserInfo } = detectDeviceAndBrowser(
    navOverride,
    screenOverride,
    docOverride,
    winOverride,
    locationOverride
  );
  const os = browserInfo.os;

  if (monitoringPlatform === "ANDROID_APP") {
    return {
      supported: capabilities.androidMediaProjection,
      monitoringPlatform,
      capabilities,
      platformGroup: "android-app",
      reasonCode: capabilities.androidMediaProjection ? "ANDROID_NATIVE_MEDIAPROJECTION" : "ANDROID_BRIDGE_UNAVAILABLE",
      reason: capabilities.androidMediaProjection
        ? "Android native screen capture (MediaProjection) is active."
        : "Android native screen capture permission is unavailable.",
      deviceInfo,
      browserInfo: {
        ...browserInfo,
        screenShareSupported: capabilities.androidMediaProjection,
        reason: capabilities.androidMediaProjection ? "ANDROID_NATIVE_MEDIAPROJECTION" : "ANDROID_BRIDGE_UNAVAILABLE"
      }
    };
  }

  if (monitoringPlatform === "MOBILE_BROWSER") {
    if (capabilities.getDisplayMedia && capabilities.secureContext) {
      return {
        supported: true,
        monitoringPlatform: "MOBILE_BROWSER",
        capabilities,
        platformGroup: os === "Android" ? "android-browser" : os === "iOS" ? "ios-browser" : "mobile-browser",
        reasonCode: "SUPPORTED",
        reason:
          "Screen sharing is supported in this mobile browser. Camera, microphone, and visibility monitoring remain active.",
        deviceInfo,
        browserInfo: {
          ...browserInfo,
          screenShareSupported: true,
          reason: "SUPPORTED"
        }
      };
    }

    if (os === "iOS") {
      return {
        supported: false,
        monitoringPlatform: "MOBILE_BROWSER",
        capabilities,
        platformGroup: "ios-browser",
        reasonCode: capabilities.secureContext ? "IOS_BROWSER_UNSUPPORTED" : "INSECURE_CONTEXT",
        reason: capabilities.secureContext
          ? "Mobile Safari/iOS browsers do not expose navigator.mediaDevices.getDisplayMedia(). Camera, microphone, and visibility monitoring remain active."
          : "Screen sharing requires an HTTPS connection.",
        deviceInfo,
        browserInfo: {
          ...browserInfo,
          screenShareSupported: false,
          reason: capabilities.secureContext ? "IOS_BROWSER_UNSUPPORTED" : "INSECURE_CONTEXT"
        }
      };
    }

    const isAndroid = os === "Android";
    const group = isAndroid ? "android-browser" : "mobile-browser";
    const code = !capabilities.secureContext
      ? "INSECURE_CONTEXT"
      : isAndroid
        ? "ANDROID_BROWSER_UNSUPPORTED"
        : "MOBILE_BROWSER_UNSUPPORTED";
    return {
      supported: false,
      monitoringPlatform: "MOBILE_BROWSER",
      capabilities,
      platformGroup: group,
      reasonCode: code,
      reason: !capabilities.secureContext
        ? "Screen sharing requires an HTTPS connection."
        : "This mobile browser does not expose navigator.mediaDevices.getDisplayMedia(). Camera, microphone, and visibility monitoring remain active.",
      deviceInfo,
      browserInfo: { ...browserInfo, screenShareSupported: false, reason: code }
    };
  }

  if (!capabilities.secureContext) {
    return {
      supported: false,
      monitoringPlatform,
      capabilities,
      platformGroup: "desktop-browser",
      reasonCode: "INSECURE_CONTEXT",
      reason: "Screen sharing requires an HTTPS connection.",
      deviceInfo,
      browserInfo: { ...browserInfo, screenShareSupported: false, reason: "INSECURE_CONTEXT" }
    };
  }

  if (!capabilities.getDisplayMedia) {
    return {
      supported: false,
      monitoringPlatform,
      capabilities,
      platformGroup: "desktop-browser",
      reasonCode: "DISPLAY_MEDIA_UNSUPPORTED",
      reason: "This browser does not expose screen capture (navigator.mediaDevices.getDisplayMedia unavailable).",
      deviceInfo,
      browserInfo: { ...browserInfo, screenShareSupported: false, reason: "DISPLAY_MEDIA_UNSUPPORTED" }
    };
  }

  return {
    supported: true,
    monitoringPlatform,
    capabilities,
    platformGroup: "desktop-browser",
    reasonCode: "SUPPORTED",
    reason: "Desktop screen sharing is supported.",
    deviceInfo,
    browserInfo: { ...browserInfo, screenShareSupported: true, reason: "SUPPORTED" }
  };
}

/**
 * Normalize DOM / WebRTC errors from setScreenShareEnabled into structured statuses.
 */
export function normalizeScreenShareError(err) {
  const name = String(err?.name || "");
  const msg = String(err?.message || "");
  const lower = `${name} ${msg}`.toLowerCase();

  if (
    name === "NotAllowedError" ||
    name === "PermissionDeniedError" ||
    lower.includes("permission denied") ||
    lower.includes("denied by system")
  ) {
    return {
      status: "DENIED",
      permissionStatus: "DENIED",
      stopReason: "permission_denied",
      message: "Screen sharing permission was denied. Click 'Share My Screen' to retry when ready."
    };
  }

  if (name === "AbortError" || name === "NotFoundError" || lower.includes("cancelled")) {
    return {
      status: "STOPPED",
      permissionStatus: "PROMPT",
      stopReason: "selection_cancelled",
      message: "Screen selection was cancelled before sharing began."
    };
  }

  if (name === "NotSupportedError" || name === "TypeError") {
    return {
      status: "UNAVAILABLE",
      permissionStatus: "UNAVAILABLE",
      stopReason: "browser_unsupported",
      message: "Screen sharing is unavailable in this browser."
    };
  }

  return {
    status: "ERROR",
    permissionStatus: "PROMPT",
    stopReason: name || "screen_share_error",
    message: msg || "Unable to start screen sharing. Check browser permissions and try again."
  };
}

/**
 * Map livekit-client ConnectionQuality enum values to persisted uppercase values.
 */
export function mapConnectionQualityValue(quality) {
  const q = String(quality || "").trim().toLowerCase();
  if (q === "excellent") return "EXCELLENT";
  if (q === "good") return "GOOD";
  if (q === "poor") return "POOR";
  if (q === "lost") return "LOST";
  return "UNKNOWN";
}

