// Headless Chromium verification for Admin Live Invigilation Screen Sharing UI
// and multi-track Camera + ScreenShare viewing flows against built admin-frontend/dist.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdtemp, rm, access } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'admin-frontend');
const chromePath = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
await access(chromePath);
await access(path.join(root, 'dist', 'index.html'));

const fixtureStudents = [
  {
    candidateId: 'cand-1',
    registrationId: 'REG-SS-001',
    hallTicketNumber: 'HT-9001',
    fullName: 'Aarav Sharma',
    studentClass: '10',
    slotKey: 'DEFAULT',
    slotLabel: 'Default Slot',
    examId: 'ex-1',
    examName: 'GTST Screening 2026',
    examStatus: 'IN_PROGRESS',
    presenceStage: 'EXAM',
    examSessionId: 'es-1',
    warningCount: 0,
    pendingAlerts: 0,
    liveSessionId: 'ls-1',
    roomId: 'rm-1',
    roomName: 'gtst_invig_ex1_c10_DEFAULT_s0',
    livekitIdentity: 'student:cand-1',
    connectionStatus: 'CONNECTED',
    rawConnectionStatus: 'CONNECTED',
    cameraStatus: 'ACTIVE',
    screenShareStatus: 'ACTIVE',
    screenSharePermission: 'GRANTED',
    screenShareInterruptions: 0,
    connectionQuality: 'EXCELLENT',
    deviceInfo: { deviceType: 'desktop', platform: 'Win32', mobile: false },
    browserInfo: { name: 'Chrome', os: 'Windows', screenShareSupported: true, displaySurface: 'monitor' },
    monitoringPlatform: 'DESKTOP_WEB',
    microphoneStatus: 'ACTIVE',
    browserCapabilities: { getUserMedia: true, getDisplayMedia: true, visibilityState: true, fullscreenEnabled: true },
    micPermissionStatus: 'GRANTED',
    lastHeartbeatAt: new Date().toISOString(),
    activeCall: null
  },
  {
    candidateId: 'cand-2',
    registrationId: 'REG-SS-002',
    hallTicketNumber: 'HT-9002',
    fullName: 'Priya Nair',
    studentClass: '10',
    slotKey: 'DEFAULT',
    slotLabel: 'Default Slot',
    examId: 'ex-1',
    examName: 'GTST Screening 2026',
    examStatus: 'IN_PROGRESS',
    presenceStage: 'EXAM',
    examSessionId: 'es-2',
    warningCount: 1,
    pendingAlerts: 1,
    liveSessionId: 'ls-2',
    roomId: 'rm-1',
    roomName: 'gtst_invig_ex1_c10_DEFAULT_s0',
    livekitIdentity: 'student:cand-2',
    connectionStatus: 'RECONNECTING',
    rawConnectionStatus: 'RECONNECTING',
    cameraStatus: 'ACTIVE',
    screenShareStatus: 'INTERRUPTED',
    screenSharePermission: 'GRANTED',
    screenShareInterruptions: 2,
    connectionQuality: 'POOR',
    deviceInfo: { deviceType: 'desktop', platform: 'MacIntel', mobile: false },
    browserInfo: { name: 'Edge', os: 'macOS', screenShareSupported: true },
    monitoringPlatform: 'DESKTOP_WEB',
    microphoneStatus: 'MUTED',
    browserCapabilities: { getUserMedia: true, getDisplayMedia: true, visibilityState: true, fullscreenEnabled: true },
    micPermissionStatus: 'GRANTED',
    lastHeartbeatAt: new Date().toISOString(),
    activeCall: null
  },
  {
    candidateId: 'cand-3',
    registrationId: 'REG-SS-003',
    hallTicketNumber: 'HT-9003',
    fullName: 'Rohan Verma',
    studentClass: '10',
    slotKey: 'DEFAULT',
    slotLabel: 'Default Slot',
    examId: 'ex-1',
    examName: 'GTST Screening 2026',
    examStatus: 'IN_PROGRESS',
    presenceStage: 'EXAM',
    examSessionId: 'es-3',
    warningCount: 0,
    pendingAlerts: 0,
    liveSessionId: 'ls-3',
    roomId: 'rm-1',
    roomName: 'gtst_invig_ex1_c10_DEFAULT_s0',
    livekitIdentity: 'student:cand-3',
    connectionStatus: 'CONNECTED',
    rawConnectionStatus: 'CONNECTED',
    cameraStatus: 'ACTIVE',
    screenShareStatus: 'UNAVAILABLE',
    screenSharePermission: 'UNAVAILABLE',
    screenShareInterruptions: 0,
    connectionQuality: 'GOOD',
    deviceInfo: { deviceType: 'mobile', platform: 'Linux armv8l', mobile: true },
    browserInfo: { name: 'Chrome', os: 'Android', screenShareSupported: false },
    monitoringPlatform: 'MOBILE_BROWSER',
    microphoneStatus: 'ACTIVE',
    browserCapabilities: { getUserMedia: true, getDisplayMedia: false, visibilityState: true, fullscreenEnabled: true },
    micPermissionStatus: 'GRANTED',
    lastHeartbeatAt: new Date().toISOString(),
    activeCall: null
  },
  {
    candidateId: 'cand-4',
    registrationId: 'REG-SS-004',
    hallTicketNumber: 'HT-9004',
    fullName: 'Meera Joshi',
    studentClass: '10',
    slotKey: 'DEFAULT',
    slotLabel: 'Default Slot',
    examId: 'ex-1',
    examName: 'GTST Screening 2026',
    examStatus: 'IN_PROGRESS',
    presenceStage: 'EXAM',
    examSessionId: 'es-4',
    warningCount: 0,
    pendingAlerts: 0,
    liveSessionId: 'ls-4',
    roomId: 'rm-1',
    roomName: 'gtst_invig_ex1_c10_DEFAULT_s0',
    livekitIdentity: 'student:cand-4',
    connectionStatus: 'CONNECTED',
    rawConnectionStatus: 'CONNECTED',
    cameraStatus: 'ACTIVE',
    screenShareStatus: 'ACTIVE',
    screenSharePermission: 'GRANTED',
    screenShareInterruptions: 0,
    connectionQuality: 'GOOD',
    deviceInfo: { deviceType: 'android-app', platform: 'Android', mobile: true },
    browserInfo: { name: 'GTST-Android-App', os: 'Android', screenShareSupported: true },
    monitoringPlatform: 'ANDROID_APP',
    microphoneStatus: 'ACTIVE',
    browserCapabilities: { getUserMedia: true, getDisplayMedia: false, visibilityState: true, fullscreenEnabled: true },
    micPermissionStatus: 'GRANTED',
    lastHeartbeatAt: new Date().toISOString(),
    activeCall: null
  }
];

const auditCalls = [];

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch {
        resolve({});
      }
    });
  });
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      let status = 200;
      let data = {};
      if (url.pathname === '/api/admin/auth/me') {
        data = { admin: { id: 'admin-1', full_name: 'Proctor Admin', name: 'Proctor Admin', email: 'proctor@gtst.invalid', role: 'admin' } };
      } else if (url.pathname === '/api/admin/dashboard') {
        data = { dashboard: {} };
      } else if (url.pathname === '/api/admin/exams') {
        data = { exams: [] };
      } else if (url.pathname === '/api/admin/candidates') {
        data = { candidates: [], total: 0, limit: 100 };
      } else if (url.pathname === '/api/admin/sessions') {
        data = { sessions: [], total: 0, limit: 100 };
      } else if (url.pathname === '/api/admin/proctoring/event-summaries') {
        data = { summaries: [] };
      } else if (url.pathname === '/api/admin/proctoring/events') {
        data = { events: [], total: 0, limit: 100 };
      } else if (url.pathname === '/api/live-invigilation/config') {
        data = { success: true, enabled: true, configured: true };
      } else if (url.pathname === '/api/live-invigilation/exams') {
        data = {
          success: true,
          exams: [
            {
              id: 'ex-1',
              examCode: 'GTST26',
              examName: 'GTST Screening 2026',
              status: 'ACTIVE',
              classes: ['10'],
              slot: { slotKey: 'DEFAULT', slotLabel: 'Default Slot' }
            }
          ]
        };
      } else if (url.pathname === '/api/live-invigilation/dashboard/stats') {
        data = {
          success: true,
          stats: {
            totalEligible: 4,
            videoConnected: 3,
            cameraDisconnected: 0,
            currentlyWriting: 4,
            submitted: 0,
            pendingActivityAlerts: 1,
            activeAudioCalls: 0,
            screenSharingActive: 2,
            screenSharingUnavailable: 1,
            screenShareInterrupted: 1,
            desktopStudents: 2,
            mobileBrowserStudents: 1,
            androidAppStudents: 1
          }
        };
      } else if (url.pathname === '/api/live-invigilation/students') {
        const ssFilter = url.searchParams.get('screenShareStatus') || 'all';
        const platformFilter = url.searchParams.get('monitoringPlatform') || 'all';
        const filtered = fixtureStudents.filter((s) => {
          if (platformFilter !== 'all' && s.monitoringPlatform !== platformFilter) return false;
          if (ssFilter === 'all') return true;
          if (ssFilter === 'INTERRUPTED_OR_STOPPED') return ['INTERRUPTED', 'STOPPED', 'DENIED', 'ERROR'].includes(s.screenShareStatus);
          return s.screenShareStatus === ssFilter;
        });
        data = { success: true, students: filtered, total: filtered.length, page: 1, limit: 12 };
      } else if (/^\/api\/live-invigilation\/students\/[^/]+\/events$/.test(url.pathname)) {
        data = {
          success: true,
          events: [
            { id: 'ev-1', event_type: 'SCREEN_SHARE_STARTED', actor_role: 'STUDENT', created_at: new Date().toISOString() }
          ]
        };
      } else if (/^\/api\/live-invigilation\/students\/[^/]+$/.test(url.pathname)) {
        const id = url.pathname.split('/').pop();
        const st = fixtureStudents.find((s) => s.candidateId === id) || fixtureStudents[0];
        data = { success: true, student: { ...st, screenShareHistory: [] } };
      } else if (url.pathname.startsWith('/api/live-invigilation/messages/')) {
        data = { success: true, messages: [] };
      } else if (url.pathname === '/api/live-invigilation/sessions/admin-token') {
        data = { success: true, tokens: [] };
      } else if (url.pathname === '/api/live-invigilation/screen-share/view-audit') {
        const body = await readBody(request);
        auditCalls.push(body);
        data = { success: true };
      } else {
        data = { success: true };
      }
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(data));
      return;
    }

    let pathname = decodeURIComponent(url.pathname);
    if (pathname === '/admin') pathname = '/';
    else if (pathname.startsWith('/admin/')) pathname = pathname.slice('/admin'.length);
    const relative = pathname.replace(/^\/+/, '');
    const candidate = path.resolve(root, 'dist', relative);
    if (!candidate.startsWith(path.join(root, 'dist') + path.sep) && candidate !== path.join(root, 'dist')) {
      response.writeHead(403);
      response.end();
      return;
    }
    const file = path.extname(candidate) ? candidate : path.join(root, 'dist', 'index.html');
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
    const payload = await readFile(file);
    response.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
    response.end(payload);
  } catch {
    if (!response.headersSent) response.writeHead(500);
    response.end();
  }
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const profile = await mkdtemp(path.join(os.tmpdir(), 'gtst-screenshare-browser-'));
let chrome;
let socket;
const exceptions = [];
let stderr = '';

try {
  chrome = spawn(
    chromePath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank'
    ],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
  );

  const debugUrl = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Chromium DevTools timeout')), 15000);
    chrome.on('error', reject);
    chrome.on('exit', (code) => reject(new Error(`Chromium exited ${code}`)));
    chrome.stderr.on('data', (chunk) => {
      stderr += chunk;
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
  });

  socket = new WebSocket(debugUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });

  let nextId = 0;
  const pending = new Map();
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);
      pending.set(id, { resolve, reject, timeout });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });

  socket.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id) {
      const op = pending.get(msg.id);
      if (!op) return;
      clearTimeout(op.timeout);
      pending.delete(msg.id);
      if (msg.error) op.reject(new Error(msg.error.message));
      else op.resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      exceptions.push(msg.params.exceptionDetails.text + ': ' + (msg.params.exceptionDetails.exception?.description || ''));
    } else if (msg.method === 'Fetch.requestPaused') {
      const reqUrl = msg.params.request.url;
      const method = reqUrl.startsWith(origin) || reqUrl.startsWith('data:') ? 'Fetch.continueRequest' : 'Fetch.failRequest';
      void send(method, { requestId: msg.params.requestId, ...(method === 'Fetch.failRequest' ? { errorReason: 'Aborted' } : {}) }, msg.sessionId).catch(() => {});
    }
  });

  const target = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  await send('Runtime.enable', {}, sessionId);
  await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId);
  await send(
    'Page.addScriptToEvaluateOnNewDocument',
    {
      source: `
        const realFetch = window.fetch.bind(window);
        window.fetch = (input, init = {}) => {
          const url = new URL(typeof input === 'string' ? input : input.url, location.href);
          if (url.pathname.startsWith('/api/')) {
            return realFetch(location.origin + url.pathname + url.search, init);
          }
          return realFetch(input, init);
        };
        localStorage.setItem("adminToken", "fixture-admin-jwt");
        localStorage.setItem("gtst_admin_v2_sidebar_collapsed", "false");
      `
    },
    sessionId
  );

  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }, sessionId);
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const wait = async (expression, label, timeoutMs = 10000) => {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if (await evaluate(expression)) return;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`Timed out waiting for ${label}. Text: ${await evaluate('document.body.innerText.slice(0, 600)')}`);
  };
  const clickButton = async (text) => {
    await wait(
      `Array.from(document.querySelectorAll('button')).some(b => b.textContent.includes(${JSON.stringify(text)}) && !b.disabled)`,
      `button ${text}`
    );
    await evaluate(
      `Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes(${JSON.stringify(text)}) && !b.disabled).click()`
    );
  };

  await send('Page.navigate', { url: `${origin}/admin/` }, sessionId);
  await clickButton('Live Invigilation');

  // 1. Overview KPI cards, interruption alert banner, and screen share badges
  await wait(
    'document.body.innerText.includes("Screens Active") && document.body.innerText.includes("Aarav Sharma") && document.body.innerText.includes("Screen Interrupted (2x)")',
    'overview screen share roster'
  );
  assert.equal(await evaluate('document.body.innerText.includes("Screen N/A (Mobile)")'), true);
  assert.equal(await evaluate('document.body.innerText.includes("Desktop (Camera + Screen): 2")'), true);
  assert.equal(await evaluate('document.body.innerText.includes("Mobile Browser (Camera Only")'), true);
  assert.equal(await evaluate('document.body.innerText.includes("Android App (Camera + Native Screen Capture): 1")'), true);
  assert.equal(await evaluate('document.body.innerText.includes("Camera + Native Screen")'), true);
  assert.equal(await evaluate('document.body.innerText.includes("Screen sharing interruptions or permission denials detected")'), true);

  // Filter by Platform = ANDROID_APP -> Meera Joshi shown, Desktop & Mobile Browser filtered out
  await evaluate(`(() => {
    const sel = Array.from(document.querySelectorAll('select')).find(s => Array.from(s.options).some(o => o.value === 'ANDROID_APP'));
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    nativeSetter.call(sel, 'ANDROID_APP');
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await wait(
    'document.body.innerText.includes("Meera Joshi") && !document.body.innerText.includes("Aarav Sharma")',
    'filtered android app student'
  );
  await evaluate(`(() => {
    const sel = Array.from(document.querySelectorAll('select')).find(s => Array.from(s.options).some(o => o.value === 'ANDROID_APP'));
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    nativeSetter.call(sel, 'all');
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await wait('document.body.innerText.includes("Aarav Sharma")', 'restored all platforms');

  // 2. Filter by Screen Share = ACTIVE -> Priya Nair filtered out
  await evaluate(`(() => {
    const sel = Array.from(document.querySelectorAll('select')).find(s => Array.from(s.options).some(o => o.value === 'ACTIVE' && o.textContent.includes('Screen Active')));
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    nativeSetter.call(sel, 'ACTIVE');
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await wait(
    'document.body.innerText.includes("Aarav Sharma") && !document.body.innerText.includes("Priya Nair")',
    'filtered screen active student'
  );

  // Reset filter to all
  await evaluate(`(() => {
    const sel = Array.from(document.querySelectorAll('select')).find(s => Array.from(s.options).some(o => o.value === 'ACTIVE' && o.textContent.includes('Screen Active')));
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    nativeSetter.call(sel, 'all');
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await wait('document.body.innerText.includes("Priya Nair")', 'restored all students');

  // 3. Multi-student Grid view: Camera + Screen mode displays 8 video elements (4 camera + 4 screen)
  await clickButton('2. Live Video Grid');
  await wait(
    'document.querySelectorAll("video[data-track-source=\\"camera\\"]").length === 4 && document.querySelectorAll("video[data-track-source=\\"screen\\"]").length === 4',
    'multi-student camera + screen tiles'
  );

  // Switch grid mode to Student Screens -> only screen tiles rendered
  await clickButton('Student Screens');
  await wait(
    'document.querySelectorAll("video[data-track-source=\\"screen\\"]").length === 4 && document.querySelectorAll("video[data-track-source=\\"camera\\"]").length === 0',
    'multi-student screen-only tiles'
  );

  // 4. Individual Student mode: Camera + Screen and Screen Only + Admin view-audit firing + Capabilities badges
  await clickButton('VIEW STUDENT');
  await wait(
    'document.body.innerText.includes("Student Screen Feed") && document.body.innerText.includes("Camera API (getUserMedia): Yes") && document.querySelectorAll("video[data-track-source=\\"screen\\"]").length === 1 && document.querySelectorAll("video[data-track-source=\\"camera\\"]").length === 1',
    'individual dual camera + screen tiles'
  );
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(auditCalls.some((c) => c.candidateId === 'cand-1' && c.viewMode === 'CAMERA_AND_SCREEN'));

  await clickButton('Screen Only');
  await wait(
    'document.querySelectorAll("video[data-track-source=\\"screen\\"]").length === 1 && document.querySelectorAll("video[data-track-source=\\"camera\\"]").length === 0',
    'individual screen-only mode'
  );
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(auditCalls.some((c) => c.candidateId === 'cand-1' && c.viewMode === 'SCREEN_ONLY'));

  assert.deepEqual(exceptions, [], 'expected zero unhandled browser exceptions');
  console.log('PASS: Admin Screen Sharing Overview, Multi-Student Grid, Individual Dual/Screen-Only Modes, Filter, Alerts, and View Audit verified in headless Chrome.');
} finally {
  socket?.close();
  if (chrome && chrome.exitCode === null) {
    chrome.kill();
    await new Promise((r) => {
      chrome.once('exit', r);
      setTimeout(r, 2000);
    });
  }
  await new Promise((r) => server.close(r));
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
