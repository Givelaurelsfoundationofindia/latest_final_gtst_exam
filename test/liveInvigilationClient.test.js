import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchLiveInvigilationConfig,
  requestStudentVideoToken,
  joinLiveInvigilationSession,
  updateLiveInvigilationStatus,
  leaveLiveInvigilationSession,
  reportScreenShareEvent,
  fetchStudentInvigilationInbox,
  replyToInvigilationMessage,
  acceptInvigilationAudioCall,
  declineInvigilationAudioCall,
  endInvigilationAudioCall,
  createStudentSfuSession,
  publishStudentSfuTracks,
  renegotiateStudentSfuSession,
  closeStudentSfuTracks,
  subscribeStudentAudioCallTrack
} from '../src/services/liveInvigilationService.js';
import {
  fetchInvigilationDashboardStats,
  fetchInvigilationStudents,
  requestAdminMonitorTokens,
  createAdminSfuSession,
  discoverAdminSfuTracks,
  subscribeAdminSfuTracks,
  renegotiateAdminSfuSession,
  closeAdminSfuTracks,
  disconnectAdminSfuSession,
  publishAdminAudioCallTrack,
  subscribeAdminAudioCallTrack,
  sendInvigilationMessage,
  requestInvigilationAudioCall,
  auditAdminScreenView
} from '../admin-frontend/src/services/liveInvigilation.js';
import {
  detectBrowserCapabilities,
  detectDeviceAndBrowser,
  getScreenShareCapability,
  normalizeScreenShareError,
  mapConnectionQualityValue
} from '../src/utils/screenShareSupport.js';
import {
  ANDROID_PROJECTION_EVENT,
  getAndroidNativeCapabilities,
  requestAndroidScreenCapture,
  stopAndroidScreenCapture,
  subscribeAndroidProjectionEvents
} from '../src/utils/androidProctoringBridge.js';
import {
  SFU_PROVIDERS,
  resolveSfuProvider,
  describeSfuTransport
} from '../src/utils/sfuTransportAdapter.js';

function setupBrowserEnv(t) {
  const storage = new Map([['adminToken', 'admin-jwt-fixture']]);
  t.mock.method(globalThis, 'fetch');
  const origStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const origWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    }
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { protocol: 'http:', hostname: 'localhost' },
      dispatchEvent: () => {},
      addEventListener: () => {},
      removeEventListener: () => {}
    }
  });

  t.after(() => {
    if (origStorage) Object.defineProperty(globalThis, 'localStorage', origStorage);
    else delete globalThis.localStorage;
    if (origWindow) Object.defineProperty(globalThis, 'window', origWindow);
    else delete globalThis.window;
  });
}

test('student liveInvigilationService calls expected endpoints with Bearer token', async (t) => {
  setupBrowserEnv(t);
  const calls = [];
  globalThis.fetch.mock.mockImplementation(async (url, init) => {
    calls.push({ url, method: init.method, auth: init.headers?.Authorization, body: init.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify({ success: true, enabled: false }), { status: 200 });
  });

  await fetchLiveInvigilationConfig();
  await requestStudentVideoToken('student-jwt', { privacyNoticeAccepted: true });
  await joinLiveInvigilationSession('student-jwt', { liveSessionId: 's1', cameraStatus: 'ACTIVE' });
  await updateLiveInvigilationStatus('student-jwt', { liveSessionId: 's1', connectionStatus: 'CONNECTED' });
  await leaveLiveInvigilationSession('student-jwt', { liveSessionId: 's1' });
  await fetchStudentInvigilationInbox('student-jwt');
  await replyToInvigilationMessage('student-jwt', { messageText: 'Understood' });
  await acceptInvigilationAudioCall('student-jwt', 'call-123');
  await declineInvigilationAudioCall('student-jwt', 'call-123', { microphonePermission: 'DENIED' });
  await endInvigilationAudioCall('student-jwt', 'call-123');

  assert.equal(calls.length, 10);
  assert.match(calls[0].url, /\/api\/live-invigilation\/config$/);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[1].auth, 'Bearer student-jwt');
  assert.match(calls[1].url, /\/api\/live-invigilation\/sessions\/token$/);
  assert.match(calls[7].url, /\/api\/live-invigilation\/calls\/call-123\/accept$/);
  assert.match(calls[8].url, /\/api\/live-invigilation\/calls\/call-123\/decline$/);
  assert.match(calls[9].url, /\/api\/live-invigilation\/calls\/call-123\/end$/);
});

test('admin liveInvigilation service serializes query filters and sends admin Bearer token', async (t) => {
  setupBrowserEnv(t);
  const calls = [];
  globalThis.fetch.mock.mockImplementation(async (url, init) => {
    calls.push({ url, method: init.method, auth: init.headers?.Authorization, body: init.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify({ success: true, stats: {}, students: [] }), { status: 200 });
  });

  await fetchInvigilationDashboardStats({ examId: 'ex-1', class: '10', slot: 'all' });
  await fetchInvigilationStudents({ examId: 'ex-1', page: 2, limit: 12, search: 'Aarav' });
  await requestAdminMonitorTokens({ roomNames: ['r1', 'r2'], examId: 'ex-1' });
  await sendInvigilationMessage({ studentId: 'st-1', messageText: 'Check camera' });
  await requestInvigilationAudioCall({ studentId: 'st-1', examId: 'ex-1' });

  assert.equal(calls.length, 5);
  assert.equal(calls[0].auth, 'Bearer admin-jwt-fixture');
  assert.match(calls[0].url, /\/api\/live-invigilation\/dashboard\/stats\?examId=ex-1&class=10$/);
  assert.match(calls[1].url, /\/api\/live-invigilation\/students\?examId=ex-1&page=2&limit=12&search=Aarav$/);
  assert.deepEqual(calls[2].body, { roomNames: ['r1', 'r2'], examId: 'ex-1' });
  assert.equal(calls[3].method, 'POST');
  assert.equal(calls[4].method, 'POST');
});

test('screenShareSupport accurately evaluates desktop, Android browser, iOS browser, and insecure origins', () => {
  const desktopSupported = getScreenShareCapability(
    {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
      platform: 'Win32',
      language: 'en-IN',
      hardwareConcurrency: 8,
      mediaDevices: { getDisplayMedia: async () => ({}) }
    },
    { width: 1920, height: 1080 },
    { protocol: 'https:', hostname: '13.235.49.247.sslip.io' }
  );
  assert.equal(desktopSupported.supported, true);
  assert.equal(desktopSupported.platformGroup, 'desktop-browser');
  assert.equal(desktopSupported.reasonCode, 'SUPPORTED');
  assert.equal(desktopSupported.browserInfo.name, 'Chrome');
  assert.equal(desktopSupported.browserInfo.os, 'Windows');

  const desktopHttp = getScreenShareCapability(
    {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0',
      mediaDevices: { getDisplayMedia: async () => ({}) }
    },
    { width: 1280, height: 720 },
    { protocol: 'http:', hostname: 'example.com' }
  );
  assert.equal(desktopHttp.supported, false);
  assert.equal(desktopHttp.reasonCode, 'INSECURE_CONTEXT');

  const androidBrowser = getScreenShareCapability(
    {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
      mediaDevices: {}
    },
    { width: 412, height: 915 },
    { protocol: 'https:', hostname: '13.235.49.247.sslip.io' }
  );
  assert.equal(androidBrowser.supported, false);
  assert.equal(androidBrowser.platformGroup, 'android-browser');
  assert.equal(androidBrowser.reasonCode, 'ANDROID_BROWSER_UNSUPPORTED');

  const iosBrowser = getScreenShareCapability(
    {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
      platform: 'iPhone',
      mediaDevices: {}
    },
    { width: 390, height: 844 },
    { protocol: 'https:', hostname: '13.235.49.247.sslip.io' }
  );
  assert.equal(iosBrowser.supported, false);
  assert.equal(iosBrowser.platformGroup, 'ios-browser');
  assert.equal(iosBrowser.reasonCode, 'IOS_BROWSER_UNSUPPORTED');

  const detected = detectDeviceAndBrowser(
    { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Edg/130.0', maxTouchPoints: 5 },
    { width: 1024, height: 1366 }
  );
  assert.equal(detected.deviceInfo.mobile, true);
  assert.equal(detected.browserInfo.os, 'iOS');

  assert.equal(normalizeScreenShareError({ name: 'NotAllowedError' }).status, 'DENIED');
  assert.equal(normalizeScreenShareError({ name: 'AbortError' }).status, 'STOPPED');
  assert.equal(normalizeScreenShareError({ name: 'NotSupportedError' }).status, 'UNAVAILABLE');
  assert.equal(mapConnectionQualityValue('excellent'), 'EXCELLENT');
  assert.equal(mapConnectionQualityValue('poor'), 'POOR');
});

test('screen-share student & admin service wrappers invoke expected endpoints', async (t) => {
  setupBrowserEnv(t);
  const calls = [];
  globalThis.fetch.mock.mockImplementation(async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ success: true }),
      text: async () => JSON.stringify({ success: true })
    };
  });

  await reportScreenShareEvent('student-jwt', { liveSessionId: 'ls-1', status: 'ACTIVE', permissionStatus: 'GRANTED' });
  await auditAdminScreenView({ liveSessionId: 'ls-1', candidateId: 'cand-1', examId: 'ex-1', viewMode: 'CAMERA_AND_SCREEN' });
  await fetchInvigilationStudents({ examId: 'ex-1', screenShareStatus: 'ACTIVE', page: 1, limit: 12 });

  assert.equal(calls.length, 3);
  assert.match(calls[0].url, /\/api\/live-invigilation\/screen-share\/event$/);
  assert.equal(calls[0].body.status, 'ACTIVE');
  assert.match(calls[1].url, /\/api\/live-invigilation\/screen-share\/view-audit$/);
  assert.equal(calls[1].body.viewMode, 'CAMERA_AND_SCREEN');
  assert.match(calls[2].url, /screenShareStatus=ACTIVE/);
});

test('cross-platform feature detection covers Windows Chrome, Windows Edge, Android Chrome, iOS Safari, Android native bridge, and SFU adapter', async () => {
  const fullDoc = {
    visibilityState: 'visible',
    fullscreenEnabled: true,
    documentElement: { requestFullscreen: async () => {} }
  };
  const iosDoc = {
    visibilityState: 'visible',
    fullscreenEnabled: false,
    documentElement: {}
  };

  // Windows Chrome
  const winChrome = getScreenShareCapability(
    {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
      platform: 'Win32',
      maxTouchPoints: 0,
      mediaDevices: { getUserMedia: async () => ({}), getDisplayMedia: async () => ({}) }
    },
    { width: 1920, height: 1080 },
    { protocol: 'https:', hostname: '13.235.49.247.sslip.io' },
    fullDoc,
    { isSecureContext: true, location: { protocol: 'https:', hostname: '13.235.49.247.sslip.io' } }
  );
  assert.equal(winChrome.monitoringPlatform, 'DESKTOP_WEB');
  assert.equal(winChrome.supported, true);
  assert.equal(winChrome.browserInfo.name, 'Chrome');
  assert.equal(winChrome.capabilities.getUserMedia, true);
  assert.equal(winChrome.capabilities.getDisplayMedia, true);
  assert.equal(winChrome.capabilities.fullscreenEnabled, true);
  assert.equal(winChrome.capabilities.visibilityState, true);

  // Windows Edge
  const winEdge = getScreenShareCapability(
    {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
      platform: 'Win32',
      maxTouchPoints: 0,
      mediaDevices: { getUserMedia: async () => ({}), getDisplayMedia: async () => ({}) }
    },
    { width: 1920, height: 1080 },
    { protocol: 'https:', hostname: '13.235.49.247.sslip.io' },
    fullDoc,
    { isSecureContext: true, location: { protocol: 'https:', hostname: '13.235.49.247.sslip.io' } }
  );
  assert.equal(winEdge.monitoringPlatform, 'DESKTOP_WEB');
  assert.equal(winEdge.supported, true);
  assert.equal(winEdge.browserInfo.name, 'Edge');
  assert.equal(winEdge.browserInfo.os, 'Windows');

  // Android Chrome (mobile browser: camera + fullscreen supported, screen capture N/A)
  const androidChrome = getScreenShareCapability(
    {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
      mediaDevices: { getUserMedia: async () => ({}) }
    },
    { width: 412, height: 915 },
    { protocol: 'https:', hostname: '13.235.49.247.sslip.io' },
    fullDoc,
    { isSecureContext: true, location: { protocol: 'https:', hostname: '13.235.49.247.sslip.io' } }
  );
  assert.equal(androidChrome.monitoringPlatform, 'MOBILE_BROWSER');
  assert.equal(androidChrome.supported, false);
  assert.equal(androidChrome.reasonCode, 'ANDROID_BROWSER_UNSUPPORTED');
  assert.equal(androidChrome.capabilities.getUserMedia, true);
  assert.equal(androidChrome.capabilities.getDisplayMedia, false);
  assert.equal(androidChrome.capabilities.fullscreenEnabled, true);

  // Android Chromium browser that exposes getDisplayMedia grants mobile screen-share access
  const androidWithDisplayMedia = getScreenShareCapability(
    {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
      mediaDevices: { getUserMedia: async () => ({}), getDisplayMedia: async () => ({}) }
    },
    { width: 800, height: 1280 },
    { protocol: 'https:', hostname: '13.235.49.247.sslip.io' },
    fullDoc,
    { isSecureContext: true, location: { protocol: 'https:', hostname: '13.235.49.247.sslip.io' } }
  );
  assert.equal(androidWithDisplayMedia.monitoringPlatform, 'MOBILE_BROWSER');
  assert.equal(androidWithDisplayMedia.supported, true);
  assert.equal(androidWithDisplayMedia.platformGroup, 'android-browser');
  assert.equal(androidWithDisplayMedia.reasonCode, 'SUPPORTED');
  assert.equal(androidWithDisplayMedia.capabilities.getDisplayMedia, true);

  // iOS Safari (mobile browser: camera + visibility supported, fullscreen & screen capture unsupported)
  const iosSafari = getScreenShareCapability(
    {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
      platform: 'iPhone',
      maxTouchPoints: 5,
      mediaDevices: { getUserMedia: async () => ({}) }
    },
    { width: 390, height: 844 },
    { protocol: 'https:', hostname: '13.235.49.247.sslip.io' },
    iosDoc,
    { isSecureContext: true, location: { protocol: 'https:', hostname: '13.235.49.247.sslip.io' } }
  );
  assert.equal(iosSafari.monitoringPlatform, 'MOBILE_BROWSER');
  assert.equal(iosSafari.supported, false);
  assert.equal(iosSafari.reasonCode, 'IOS_BROWSER_UNSUPPORTED');
  assert.equal(iosSafari.browserInfo.name, 'Safari');
  assert.equal(iosSafari.browserInfo.os, 'iOS');
  assert.equal(iosSafari.capabilities.fullscreenEnabled, false);
  assert.equal(iosSafari.capabilities.getUserMedia, true);
  assert.equal(iosSafari.capabilities.visibilityState, true);

  // Android Native App bridge (MediaProjection ready)
  const listeners = new Map();
  let stopped = false;
  const androidWin = {
    isSecureContext: true,
    location: { protocol: 'https:', hostname: '13.235.49.247.sslip.io' },
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: (name) => listeners.delete(name),
    GTSTAndroidBridge: {
      isNativeApp: () => true,
      getCapabilities: () => JSON.stringify({
        mediaProjectionSupported: true,
        cameraSupported: true,
        microphoneSupported: true,
        appVersion: '2.4.0',
        sdkInt: 34
      }),
      requestMediaProjection: async () => ({ granted: true, status: 'ACTIVE' }),
      stopMediaProjection: async () => { stopped = true; }
    }
  };

  const androidApp = getScreenShareCapability(
    {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
      mediaDevices: { getUserMedia: async () => ({}) }
    },
    { width: 412, height: 915 },
    { protocol: 'https:', hostname: '13.235.49.247.sslip.io' },
    fullDoc,
    androidWin
  );
  assert.equal(androidApp.monitoringPlatform, 'ANDROID_APP');
  assert.equal(androidApp.supported, true);
  assert.equal(androidApp.reasonCode, 'ANDROID_NATIVE_MEDIAPROJECTION');
  assert.equal(androidApp.browserInfo.name, 'GTST-Android-App');
  assert.equal(androidApp.capabilities.androidMediaProjection, true);

  const nativeCaps = getAndroidNativeCapabilities(androidWin);
  assert.equal(nativeCaps.appVersion, '2.4.0');
  assert.equal(nativeCaps.sdkInt, 34);
  const startCapture = await requestAndroidScreenCapture({ candidateId: 'c1' }, androidWin);
  assert.equal(startCapture.granted, true);
  assert.equal(startCapture.status, 'ACTIVE');

  const receivedEvents = [];
  const unsub = subscribeAndroidProjectionEvents((detail) => receivedEvents.push(detail), androidWin);
  listeners.get(ANDROID_PROJECTION_EVENT)?.({ detail: { status: 'STOPPED', reason: 'android_system_stopped' } });
  assert.deepEqual(receivedEvents, [{ status: 'STOPPED', reason: 'android_system_stopped' }]);
  unsub();
  assert.equal(await stopAndroidScreenCapture(androidWin), true);
  assert.equal(stopped, true);

  // Pure feature-detection probe without userAgent
  const detectedCaps = detectBrowserCapabilities(
    { mediaDevices: { getUserMedia: async () => ({}), getDisplayMedia: async () => ({}) } },
    fullDoc,
    { isSecureContext: true, location: { protocol: 'https:', hostname: 'exam.gtst.in' } }
  );
  assert.equal(detectedCaps.getUserMedia, true);
  assert.equal(detectedCaps.getDisplayMedia, true);
  assert.equal(detectedCaps.fullscreenEnabled, true);

  // SFU transport adapter (Cloudflare Realtime SFU)
  assert.equal(resolveSfuProvider({ sfuProvider: 'cloudflare-realtime' }), SFU_PROVIDERS.CLOUDFLARE_REALTIME);
  assert.equal(resolveSfuProvider({ sfuProvider: 'livekit' }), SFU_PROVIDERS.CLOUDFLARE_REALTIME);
  assert.equal(resolveSfuProvider({}), SFU_PROVIDERS.CLOUDFLARE_REALTIME);
  assert.equal(describeSfuTransport(SFU_PROVIDERS.CLOUDFLARE_REALTIME).label, 'Cloudflare Realtime SFU');
  assert.equal(describeSfuTransport(SFU_PROVIDERS.CLOUDFLARE_REALTIME).supportsDualVideoTracks, true);
});

test('Cloudflare Realtime SFU client & admin service endpoints route cleanly without secrets', async (t) => {
  setupBrowserEnv(t);
  const calls = [];
  globalThis.fetch.mock.mockImplementation(async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', auth: init.headers?.Authorization, body: init.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  });

  await createStudentSfuSession('student-jwt', { privacyNoticeAccepted: true });
  await publishStudentSfuTracks('student-jwt', { sessionId: 'cf-st-1', tracks: [{ kind: 'camera', mid: '0' }] });
  await renegotiateStudentSfuSession('student-jwt', { sessionId: 'cf-st-1', sessionDescription: { type: 'answer', sdp: 'v=0...' } });
  await closeStudentSfuTracks('student-jwt', { sessionId: 'cf-st-1', kinds: ['screen'], force: true });
  await subscribeStudentAudioCallTrack('student-jwt', { callId: 'call-1', sessionId: 'cf-st-1' });

  await createAdminSfuSession({ examId: 'ex-1' });
  await discoverAdminSfuTracks({ examId: 'ex-1' });
  await subscribeAdminSfuTracks({ adminSessionId: 'cf-adm-1', subscriptions: [{ studentId: 'st-1', kinds: ['camera', 'screen'] }] });
  await renegotiateAdminSfuSession({ adminSessionId: 'cf-adm-1', sessionDescription: { type: 'answer', sdp: 'v=0...' } });
  await closeAdminSfuTracks({ adminSessionId: 'cf-adm-1', mids: ['1'], force: true });
  await disconnectAdminSfuSession({ adminSessionId: 'cf-adm-1' });
  await publishAdminAudioCallTrack({ callId: 'call-1', adminSessionId: 'cf-adm-audio', mid: '0', sessionDescription: { type: 'offer', sdp: 'v=0...' } });
  await subscribeAdminAudioCallTrack({ callId: 'call-1', adminSessionId: 'cf-adm-audio' });

  assert.equal(calls.length, 13);
  assert.match(calls[0].url, /\/api\/live-invigilation\/sfu\/session$/);
  assert.match(calls[1].url, /\/api\/live-invigilation\/sfu\/tracks\/publish$/);
  assert.equal(calls[2].method, 'PUT');
  assert.match(calls[2].url, /\/api\/live-invigilation\/sfu\/renegotiate$/);
  assert.equal(calls[3].method, 'PUT');
  assert.match(calls[3].url, /\/api\/live-invigilation\/sfu\/tracks\/close$/);
  assert.match(calls[4].url, /\/api\/live-invigilation\/sfu\/audio-call\/subscribe$/);
  assert.equal(calls[5].auth, 'Bearer admin-jwt-fixture');
  assert.match(calls[5].url, /\/api\/live-invigilation\/sfu\/admin\/session$/);
  assert.match(calls[6].url, /\/api\/live-invigilation\/sfu\/admin\/tracks\?examId=ex-1$/);
  assert.match(calls[7].url, /\/api\/live-invigilation\/sfu\/admin\/subscribe$/);
  assert.equal(calls[8].method, 'PUT');
  assert.match(calls[8].url, /\/api\/live-invigilation\/sfu\/admin\/renegotiate$/);
  assert.equal(calls[9].method, 'PUT');
  assert.match(calls[9].url, /\/api\/live-invigilation\/sfu\/admin\/tracks\/close$/);
  assert.match(calls[10].url, /\/api\/live-invigilation\/sfu\/admin\/disconnect$/);
  assert.match(calls[11].url, /\/api\/live-invigilation\/sfu\/admin\/audio-call\/publish$/);
  assert.match(calls[12].url, /\/api\/live-invigilation\/sfu\/admin\/audio-call\/subscribe$/);
});

