/**
 * Runtime integration interface for an official GTST+ Android WebView shell
 * hosting native MediaProjection + LiveKit Android SDK screen capture.
 *
 * Mobile web browsers (Android Chrome / iOS Safari) do not expose reliable full
 * device screen capture, so this bridge remains inactive in mobile browsers and
 * only activates when an authenticated Android native host injects
 * `window.GTSTAndroidBridge`.
 */

export const ANDROID_PROJECTION_EVENT = 'gtst:android-media-projection';

export function getAndroidBridge(winOverride) {
  const win = winOverride !== undefined
    ? winOverride
    : typeof window !== 'undefined'
      ? window
      : null;
  const bridge = win?.GTSTAndroidBridge;
  if (!bridge || typeof bridge !== 'object') return null;
  return bridge;
}

export function isAndroidNativeApp(winOverride) {
  const bridge = getAndroidBridge(winOverride);
  if (!bridge) return false;
  if (typeof bridge.isNativeApp === 'function') {
    try {
      return Boolean(bridge.isNativeApp());
    } catch {
      return false;
    }
  }
  return Boolean(
    bridge.isGTSTAndroidApp === true ||
    typeof bridge.requestMediaProjection === 'function'
  );
}

export function getAndroidNativeCapabilities(winOverride) {
  const bridge = getAndroidBridge(winOverride);
  if (!bridge || !isAndroidNativeApp(winOverride)) {
    return {
      available: false,
      mediaProjectionSupported: false,
      cameraSupported: false,
      microphoneSupported: false,
      appVersion: null
    };
  }

  let parsed = {};
  if (typeof bridge.getCapabilities === 'function') {
    try {
      const raw = bridge.getCapabilities();
      parsed = typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
    } catch {
      parsed = {};
    }
  }

  return {
    available: true,
    mediaProjectionSupported: parsed.mediaProjectionSupported !== false,
    cameraSupported: parsed.cameraSupported !== false,
    microphoneSupported: parsed.microphoneSupported !== false,
    appVersion: typeof parsed.appVersion === 'string' ? parsed.appVersion : null,
    sdkInt: Number.isFinite(Number(parsed.sdkInt)) ? Number(parsed.sdkInt) : null
  };
}

export async function requestAndroidScreenCapture(sessionContext = {}, winOverride) {
  const bridge = getAndroidBridge(winOverride);
  if (!bridge || !isAndroidNativeApp(winOverride)) {
    return { supported: false, granted: false, reasonCode: 'ANDROID_APP_REQUIRED' };
  }
  if (typeof bridge.requestMediaProjection !== 'function') {
    return { supported: false, granted: false, reasonCode: 'BRIDGE_METHOD_MISSING' };
  }
  const raw = await Promise.resolve(bridge.requestMediaProjection(JSON.stringify(sessionContext)));
  const res = typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
  return {
    supported: true,
    granted: Boolean(res.granted),
    status: res.status || (res.granted ? 'ACTIVE' : 'DENIED'),
    reasonCode: res.reasonCode || null
  };
}

export async function stopAndroidScreenCapture(winOverride) {
  const bridge = getAndroidBridge(winOverride);
  if (!bridge || !isAndroidNativeApp(winOverride) || typeof bridge.stopMediaProjection !== 'function') {
    return false;
  }
  await Promise.resolve(bridge.stopMediaProjection());
  return true;
}

export function subscribeAndroidProjectionEvents(handler, winOverride) {
  const win = winOverride !== undefined
    ? winOverride
    : typeof window !== 'undefined'
      ? window
      : null;
  if (!win || typeof win.addEventListener !== 'function' || typeof handler !== 'function') {
    return () => {};
  }
  const listener = (event) => {
    handler(event?.detail || {});
  };
  win.addEventListener(ANDROID_PROJECTION_EVENT, listener);
  return () => win.removeEventListener(ANDROID_PROJECTION_EVENT, listener);
}

