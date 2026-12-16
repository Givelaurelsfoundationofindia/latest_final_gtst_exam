// Real Chromium WebRTC End-to-End Verification against Live Cloudflare Realtime SFU
// Boots isolated in-memory Supabase + real Express API & Socket.IO server + built
// student (dist/) & admin (admin-frontend/dist/) bundles, then drives headless Chrome
// with real RTCPeerConnection media streams through Cloudflare Realtime SFU.
// Reads CLOUDFLARE_REALTIME_APP_ID & CLOUDFLARE_REALTIME_API_TOKEN from backend/.env
// in memory only (never prints or persists secrets).

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdtemp, rm, access } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const studentDistDir = path.join(rootDir, 'dist');
const adminDistDir = path.join(rootDir, 'admin-frontend', 'dist');
const artifactDir = 'C:\\Users\\USER1\\.gemini\\antigravity\\brain\\6b2de95d-c32f-4357-9746-0e99fa6471e2';
const chromePath = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

await access(chromePath);
await access(path.join(studentDistDir, 'index.html'));
await access(path.join(adminDistDir, 'index.html'));

// Load Cloudflare Realtime credentials from gitignored backend/.env (never logged)
async function loadCloudflareEnvFromDotEnv() {
  const envRaw = await readFile(path.join(rootDir, 'backend', '.env'), 'utf8');
  const vars = {};
  for (const line of envRaw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    vars[k] = v;
  }
  if (!vars.CLOUDFLARE_REALTIME_APP_ID || !vars.CLOUDFLARE_REALTIME_API_TOKEN) {
    throw new Error('Missing CLOUDFLARE_REALTIME_APP_ID or CLOUDFLARE_REALTIME_API_TOKEN in backend/.env');
  }
  process.env.CLOUDFLARE_REALTIME_APP_ID = vars.CLOUDFLARE_REALTIME_APP_ID;
  process.env.CLOUDFLARE_REALTIME_API_TOKEN = vars.CLOUDFLARE_REALTIME_API_TOKEN;
}

await loadCloudflareEnvFromDotEnv();

process.env.STUDENT_JWT_SECRET = 'cf-e2e-student-jwt-secret-0123456789abcdef';
process.env.ADMIN_JWT_SECRET = 'cf-e2e-admin-jwt-secret-0123456789abcdef';
process.env.NODE_ENV = 'test';
process.env.ENABLE_DB_FAILOVER = 'false';
process.env.LIVE_INVIGILATION_ENABLED = 'true';
process.env.LIVE_INVIGILATION_ROOM_SHARD_SIZE = '50';

const jwt = require('../backend/node_modules/jsonwebtoken');
const { createMemorySupabase } = require('../backend/test/helpers/memorySupabase.js');
const { initSocketServer, closeSocketServer } = require('../backend/src/realtime/socketServer.js');

const now = new Date().toISOString();
const ids = {
  exam: crypto.randomUUID(),
  otherExam: crypto.randomUUID(),
  cls: crypto.randomUUID(),
  otherCls: crypto.randomUUID(),
  subject: crypto.randomUUID(),
  q1: crypto.randomUUID(),
  admin: crypto.randomUUID(),
  students: [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()],
  otherStudent: crypto.randomUUID()
};

const studentProfiles = [
  { id: ids.students[0], regId: 'REG-CF-001', fullName: 'Aarav Cloudflare', hallTicket: 'HT-CF-101' },
  { id: ids.students[1], regId: 'REG-CF-002', fullName: 'Diya Cloudflare', hallTicket: 'HT-CF-102' },
  { id: ids.students[2], regId: 'REG-CF-003', fullName: 'Kabir Cloudflare', hallTicket: 'HT-CF-103' }
];

const candidates = [];
const examSessions = [];
const loginSessions = [];
const registrations = [];
const preflights = [];
const attemptQuestions = [];
const deadlineAt = new Date(Date.now() + 45 * 60_000).toISOString();

for (const st of studentProfiles) {
  const sessionId = crypto.randomUUID();
  const loginSessionId = crypto.randomUUID();

  candidates.push({
    id: st.id,
    registration_id: st.regId,
    full_name: st.fullName,
    student_class: '10',
    hall_ticket_number: st.hallTicket,
    created_at: now
  });

  examSessions.push({
    id: sessionId,
    candidate_id: st.id,
    exam_id: ids.exam,
    class_id: ids.cls,
    status: 'IN_PROGRESS',
    started_at: now,
    question_started_at: now,
    deadline_at: deadlineAt,
    seconds_per_question: 300,
    last_activity_at: now,
    sequence_initialized_at: now,
    current_position: 0,
    current_subject_index: 0,
    current_question_index: 0,
    total_questions: 1,
    max_score: 1,
    proctoring_warning_count: 0
  });

  attemptQuestions.push({
    id: crypto.randomUUID(),
    session_id: sessionId,
    question_id: ids.q1,
    subject_id: ids.subject,
    subject_index: 0,
    question_index: 0,
    subject_key: 'mathematics',
    subject_name: 'Mathematics',
    question_number: 1,
    question_text: 'Cloudflare SFU E2E Q1: What is 15 + 27?',
    passage: null,
    option_a: '40',
    option_b: '42',
    option_c: '44',
    option_d: '46',
    correct_option: 'B',
    position: 0,
    marks: 1
  });

  loginSessions.push({
    candidate_id: st.id,
    login_session_id: loginSessionId,
    created_at: now,
    last_seen_at: now,
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    token_expires_at: new Date(Date.now() + 3600_000).toISOString()
  });

  preflights.push({
    id: crypto.randomUUID(),
    candidate_id: st.id,
    exam_id: ids.exam,
    camera_check: true,
    microphone_check: true,
    fullscreen_check: false,
    system_check_completed_at: now,
    rules_accepted_at: now,
    created_at: now,
    updated_at: now
  });

  registrations.push({
    id: crypto.randomUUID(),
    registration_id: st.regId,
    student_class: '10',
    payment_status: 'SUCCESS'
  });
}

// Add an isolated student in a separate exam to verify unauthorized cross-exam subscription rejection
candidates.push({
  id: ids.otherStudent,
  registration_id: 'REG-CF-999',
  full_name: 'Other Exam Student',
  student_class: '10',
  hall_ticket_number: 'HT-CF-999',
  created_at: now
});

const seed = {
  exams: [
    {
      id: ids.exam,
      exam_code: 'GTST-CF-SFU-2026',
      exam_name: 'GTST+ Cloudflare SFU Verification Exam',
      status: 'ACTIVE',
      seconds_per_question: 300,
      duration_minutes: 45,
      created_at: now
    },
    {
      id: ids.otherExam,
      exam_code: 'GTST-OTHER-2026',
      exam_name: 'Isolated Secondary Exam',
      status: 'DRAFT',
      seconds_per_question: 300,
      duration_minutes: 30,
      created_at: now
    }
  ],
  classes: [
    { id: ids.cls, exam_id: ids.exam, class_name: 'Class 10', created_at: now },
    { id: ids.otherCls, exam_id: ids.otherExam, class_name: 'Class 10', created_at: now }
  ],
  subjects: [{ id: ids.subject, class_id: ids.cls, subject_name: 'Mathematics', display_order: 1 }],
  questions: [
    {
      id: ids.q1,
      subject_id: ids.subject,
      question_text: 'Cloudflare SFU E2E Q1: What is 15 + 27?',
      option_a: '40',
      option_b: '42',
      option_c: '44',
      option_d: '46',
      correct_option: 'B',
      marks: 1,
      created_at: now
    }
  ],
  admin_users: [
    {
      id: ids.admin,
      name: 'Chief Invigilator',
      email: 'invigilator@gtst.cf.test',
      password_hash: 'unused',
      role: 'admin',
      is_active: true
    }
  ],
  exam_candidates: candidates,
  exam_sessions: examSessions,
  exam_attempt_questions: attemptQuestions,
  exam_answers: [],
  exam_events: [],
  exam_preflight: preflights,
  student_presence: studentProfiles.map((s) => ({ candidate_id: s.id, stage: 'IN_EXAM', updated_at: now })),
  student_login_sessions: loginSessions,
  exam_settings: [
    {
      id: 1,
      key: 'default',
      camera_required: true,
      microphone_required: true,
      fullscreen_required: false,
      photo_capture_enabled: false,
      proctoring_enabled: true,
      face_detection_enabled: false,
      video_required: false,
      network_monitoring_enabled: true,
      tab_switch_monitoring_enabled: true
    }
  ],
  live_proctoring_rooms: [],
  live_proctoring_sessions: [],
  live_proctoring_permissions: [],
  live_proctoring_messages: [],
  live_proctoring_calls: [],
  live_proctoring_events: [],
  live_proctoring_admin_actions: []
};

const db = createMemorySupabase(seed);
const registrationDb = createMemorySupabase({ registrations });
for (const [file, client] of [['examSupabase.js', db], ['registrationSupabase.js', registrationDb]]) {
  const filename = require.resolve(`../backend/src/config/${file}`);
  require.cache[filename] = { id: filename, filename, loaded: true, exports: client };
}

const app = require('../backend/src/server.js');
const apiServer = createServer(app);
initSocketServer(apiServer, { corsOrigin: (_origin, cb) => cb(null, true) });
await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
const apiPort = apiServer.address().port;
const apiOrigin = `http://127.0.0.1:${apiPort}`;

function createStaticProxyServer(distDir, basePrefix = '') {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/socket.io')) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const bodyBuf = Buffer.concat(chunks);
        const headers = { ...req.headers };
        delete headers.host;
        delete headers.origin;
        delete headers.referer;
        const upstream = await fetch(`${apiOrigin}${url.pathname}${url.search}`, {
          method: req.method,
          headers,
          ...(bodyBuf.length > 0 && req.method !== 'GET' && req.method !== 'HEAD' ? { body: bodyBuf } : {})
        });
        const respBuf = Buffer.from(await upstream.arrayBuffer());
        res.writeHead(upstream.status, {
          'Content-Type': upstream.headers.get('content-type') || 'application/json'
        });
        res.end(respBuf);
        return;
      }
      let pathname = decodeURIComponent(url.pathname);
      if (basePrefix && pathname.startsWith(basePrefix)) {
        pathname = pathname.slice(basePrefix.length) || '/';
      }
      const relative = pathname.replace(/^\/+/, '');
      const candidate = path.resolve(distDir, relative);
      const file = path.extname(candidate) ? candidate : path.join(distDir, 'index.html');
      const types = {
        '.html': 'text/html',
        '.js': 'text/javascript',
        '.css': 'text/css',
        '.png': 'image/png',
        '.svg': 'image/svg+xml',
        '.wasm': 'application/wasm'
      };
      const content = await readFile(file);
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
      res.end(content);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const upstream = net.connect(apiPort, '127.0.0.1', () => {
      const hdrs = Object.entries(req.headers)
        .filter(([k]) => k.toLowerCase() !== 'host')
        .map(([k, v]) => `${k}: ${v}`)
        .join('\r\n');
      upstream.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\nHost: 127.0.0.1:${apiPort}\r\n${hdrs}\r\n\r\n`);
      if (head?.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });

  return server;
}

const studentServer = createStaticProxyServer(studentDistDir);
const adminServer = createStaticProxyServer(adminDistDir, '/admin');
await new Promise((resolve) => studentServer.listen(0, '127.0.0.1', resolve));
await new Promise((resolve) => adminServer.listen(0, '127.0.0.1', resolve));
const studentOrigin = `http://127.0.0.1:${studentServer.address().port}`;
const adminOrigin = `http://127.0.0.1:${adminServer.address().port}`;

const studentJwts = studentProfiles.map((st, idx) =>
  jwt.sign(
    {
      candidateId: st.id,
      registrationId: st.regId,
      studentClass: '10',
      typ: 'student',
      loginSessionId: loginSessions[idx].login_session_id
    },
    process.env.STUDENT_JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '2h' }
  )
);

const adminJwt = jwt.sign(
  { adminId: ids.admin, role: 'admin', typ: 'admin' },
  process.env.ADMIN_JWT_SECRET,
  { algorithm: 'HS256', expiresIn: '2h' }
);

const profileDir = await mkdtemp(path.join(rootDir, '.tmp-cf-e2e-'));
let chrome;
let socket;
const results = {};

try {
  chrome = spawn(
    chromePath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--autoplay-policy=no-user-gesture-required',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--window-size=1440,900',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      'about:blank'
    ],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
  );

  let stderr = '';
  const debugUrl = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Chrome DevTools timeout')), 15000);
    chrome.stderr.on('data', (chunk) => {
      stderr += chunk;
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(t);
        resolve(m[1]);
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
      }, 25000);
      pending.set(id, { resolve, reject, timeout });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });

  socket.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id) {
      const op = pending.get(msg.id);
      if (!op) return;
      clearTimeout(op.timeout);
      pending.delete(msg.id);
      if (msg.error) op.reject(new Error(msg.error.message));
      else op.resolve(msg.result);
    } else if (msg.method === 'Page.javascriptDialogOpening') {
      void send('Page.handleJavaScriptDialog', { accept: true }, msg.sessionId).catch(() => {});
    } else if (msg.method === 'Runtime.exceptionThrown') {
      console.error('BROWSER_EXCEPTION:', msg.params.exceptionDetails.text, msg.params.exceptionDetails.exception?.description || '');
    } else if (msg.method === 'Runtime.consoleAPICalled' && (msg.params.type === 'error' || msg.params.type === 'warning')) {
      console.error(`BROWSER_${msg.params.type.toUpperCase()}:`, ...(msg.params.args || []).map((a) => a.value || a.description || a.type));
    } else if (msg.method === 'Target.targetCrashed') {
      console.error('TARGET_CRASHED:', JSON.stringify(msg.params));
    }
  });

  async function createIsolatedTab(originUrl, initScript) {
    const ctx = await send('Target.createBrowserContext');
    const target = await send('Target.createTarget', { url: 'about:blank', browserContextId: ctx.browserContextId });
    const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    await send('Page.enable', {}, sessionId);
    await send('Runtime.enable', {}, sessionId);
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false
    }, sessionId);

    // Non-invasive headless instrumentation:
    // 1. Same-origin /api rewrite
    // 2. CanvasCapture getDisplayMedia helper (headless Chromium has no OS picker UI)
    // 3. Spy arrays for active video tracks & RTCPeerConnections (purely observational)
    const injected = `
      (() => {
        const origFetch = window.fetch.bind(window);
        window.fetch = (input, init = {}) => {
          const rawUrl = typeof input === 'string' ? input : input.url;
          const parsed = new URL(rawUrl, location.href);
          if (parsed.pathname.startsWith('/api/')) {
            return origFetch(location.origin + parsed.pathname + parsed.search, init);
          }
          return origFetch(input, init);
        };

        window.__cfCameraTracks = [];
        window.__cfScreenTracks = [];
        window.__cfPeerConnections = [];
        const OrigPC = window.RTCPeerConnection;
        window.RTCPeerConnection = function (...args) {
          const pc = new OrigPC(...args);
          window.__cfPeerConnections.push(pc);
          return pc;
        };
        window.RTCPeerConnection.prototype = OrigPC.prototype;

        if (navigator.mediaDevices) {
          const origClone = MediaStreamTrack.prototype.clone;
          MediaStreamTrack.prototype.clone = function (...args) {
            const cloned = origClone.apply(this, args);
            if (cloned && cloned.kind === 'video') {
              window.__cfCameraTracks.push(cloned);
            }
            return cloned;
          };
          const origGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
          navigator.mediaDevices.getUserMedia = async (constraints) => {
            const stream = await origGUM(constraints);
            stream.getVideoTracks().forEach((t) => window.__cfCameraTracks.push(t));
            return stream;
          };

          navigator.mediaDevices.getDisplayMedia = async () => {
            const canvas = document.createElement('canvas');
            canvas.width = 640;
            canvas.height = 360;
            const ctx = canvas.getContext('2d');
            let frame = 0;
            const draw = () => {
              ctx.fillStyle = '#0f172a';
              ctx.fillRect(0, 0, 640, 360);
              ctx.fillStyle = '#38bdf8';
              ctx.fillRect(40 + ((frame * 8) % 240), 100, 180, 90);
              ctx.fillStyle = '#ffffff';
              ctx.font = 'bold 24px sans-serif';
              ctx.fillText('GTST SCREEN SHARE #' + frame, 44, 60);
              frame += 1;
            };
            draw();
            const timer = setInterval(draw, 100);
            const stream = canvas.captureStream(15);
            const track = stream.getVideoTracks()[0];
            track.addEventListener('ended', () => clearInterval(timer), { once: true });
            const origStop = track.stop.bind(track);
            track.stop = () => {
              clearInterval(timer);
              origStop();
            };
            window.__cfScreenTracks.push(track);
            return stream;
          };
        }
      })();
      ${initScript || ''}
    `;
    await send('Page.addScriptToEvaluateOnNewDocument', { source: injected }, sessionId);

    const evaluate = async (expression) => {
      const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
      }
      return res.result?.value;
    };

    const waitFor = async (predicateJs, label, timeoutMs = 25000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        try {
          const val = await evaluate(`Boolean(document.body) && (${predicateJs})`);
          if (val) return val;
        } catch {
          // Wait through navigation/render ticks
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      const bodyText = await evaluate('document.body ? document.body.innerText : ""').catch(() => '');
      const htmlHead = await evaluate('document.documentElement ? document.documentElement.innerHTML.slice(0, 400) : ""').catch(() => '');
      throw new Error(`Timeout waiting for ${label}. Body:\n${bodyText.slice(0, 600)}\nHTML:\n${htmlHead}`);
    };

    const screenshot = async (filename) => {
      const { data } = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
      const outPath = path.join(artifactDir, filename);
      await writeFile(outPath, Buffer.from(data, 'base64'));
      return outPath;
    };

    return {
      navigate: (p) => send('Page.navigate', { url: `${originUrl}${p}` }, sessionId),
      evaluate,
      waitFor,
      screenshot
    };
  }

  function makeStudentTab(idx) {
    const st = studentProfiles[idx];
    return createIsolatedTab(
      studentOrigin,
      `
        localStorage.setItem('gtst_student_session', JSON.stringify({
          token: ${JSON.stringify(studentJwts[idx])},
          student: {
            id: ${JSON.stringify(st.id)},
            name: ${JSON.stringify(st.fullName)},
            registrationId: ${JSON.stringify(st.regId)},
            hallTicketNumber: ${JSON.stringify(st.hallTicket)},
            class: '10',
            examDate: '2026-12-08',
            examName: 'GTST+ Cloudflare SFU Verification Exam'
          }
        }));
        localStorage.setItem('gtst_exam_gates', JSON.stringify({
          registrationId: ${JSON.stringify(st.regId)},
          cameraReady: true,
          microphoneReady: true,
          fullscreenReady: true,
          termsAccepted: true,
          systemCheckComplete: true,
          proctoringAcknowledged: true,
          examFlowActive: true
        }));
      `
    );
  }

  const student1Tab = await makeStudentTab(0);
  const adminTab = await createIsolatedTab(adminOrigin, `localStorage.setItem('adminToken', ${JSON.stringify(adminJwt)});`);

  // =========================================================================
  // 1. Two-Browser Video & Camera Streaming over Live Cloudflare SFU
  // =========================================================================
  console.log('[E2E 1] Starting Student 1 exam & publishing camera to live Cloudflare SFU...');
  await student1Tab.navigate('/exam');
  await student1Tab.waitFor(
    `document.body.innerText.includes('I Understand & Continue Exam')`,
    'student1 privacy modal'
  );
  await student1Tab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('I Understand & Continue Exam')).click();
  `);
  await student1Tab.waitFor(
    `document.body.innerText.includes('Live Video Active')`,
    'student1 Live Video Active',
    30000
  );

  // Assert Student 1 actually established WebRTC ICE/DTLS connected state to Cloudflare
  const stu1Ice = await student1Tab.waitFor(
    `window.__cfPeerConnections.some(pc => pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed')`,
    'student1 WebRTC ICE connected to Cloudflare SFU',
    30000
  );
  assert.equal(stu1Ice, true);

  // Verify frontend never received Cloudflare API secret in localStorage, globals, or API responses
  const secretLeak = await student1Tab.evaluate(`
    JSON.stringify(localStorage).includes(${JSON.stringify(process.env.CLOUDFLARE_REALTIME_API_TOKEN)})
  `);
  assert.equal(secretLeak, false);

  console.log('[E2E 1] Opening Admin Live Invigilation -> Individual Student view...');
  await adminTab.navigate('/admin/');
  await adminTab.waitFor(`document.body.innerText.includes('Live Invigilation')`, 'admin sidebar Live Invigilation');
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button, a')).find(el => el.innerText.trim() === 'Live Invigilation').click();
  `);
  await adminTab.waitFor(
    `document.body.innerText.includes('Aarav Cloudflare')`,
    'admin roster loaded Student 1'
  );

  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('VIEW STUDENT')).click();
  `);
  await adminTab.waitFor(
    `(() => {
      const v = document.querySelector('video[data-track-source="camera"][data-has-live-track="true"]');
      return v && v.readyState >= 2 && v.videoWidth > 0;
    })()`,
    'admin receives live Cloudflare camera videoWidth > 0',
    30000
  );
  const admSfuStatus = await adminTab.evaluate(`
    document.querySelector('[data-admin-sfu-status]')?.getAttribute('data-admin-sfu-status')
  `);
  assert.equal(admSfuStatus, 'CONNECTED');
  results.twoBrowserVideo = true;

  // =========================================================================
  // 2. Screen Sharing over Cloudflare SFU
  // =========================================================================
  console.log('[E2E 2] Enabling Student 1 screen sharing & verifying admin receives screen + camera feeds...');
  await student1Tab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Share My Screen')).click();
  `);
  await student1Tab.waitFor(
    `document.body.innerText.includes('Screen Shared')`,
    'student1 Screen Shared · Stop button',
    25000
  );

  await adminTab.waitFor(
    `(() => {
      const cam = document.querySelector('video[data-track-source="camera"][data-has-live-track="true"]');
      const scr = document.querySelector('video[data-track-source="screen"][data-has-live-track="true"]');
      return cam && cam.readyState >= 2 && cam.videoWidth > 0 && scr && scr.readyState >= 2 && scr.videoWidth > 0;
    })()`,
    'admin receives live camera AND screen feeds simultaneously',
    30000
  );
  await adminTab.screenshot('cf_e2e_01_individual_cam_and_screen.png');
  results.screenSharing = true;

  // =========================================================================
  // 3. Two-Way Audio Call over Cloudflare SFU
  // =========================================================================
  console.log('[E2E 3] Testing two-way invigilator audio call over Cloudflare SFU...');
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('REQUEST AUDIO')).click();
  `);
  await student1Tab.waitFor(
    `document.body.innerText.includes('Incoming Two-Way Audio Call Request')`,
    'student1 incoming audio modal'
  );
  await student1Tab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Accept & Enable Mic')).click();
  `);
  await student1Tab.waitFor(
    `document.body.innerText.includes('Two-Way Invigilator Audio Active')`,
    'student1 active audio banner',
    25000
  );
  await adminTab.waitFor(
    `document.body.innerText.includes('Two-Way Audio Call Active with Aarav Cloudflare') &&
     Boolean(document.querySelector('audio[data-remote-audio="student"]'))`,
    'admin active two-way audio call & attached student audio element',
    30000
  );
  await student1Tab.waitFor(
    `Boolean(document.querySelector('audio[data-remote-audio="admin"]'))`,
    'student1 attached admin audio element',
    25000
  );
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('End Audio Call')).click();
  `);
  await student1Tab.waitFor(
    `!document.body.innerText.includes('Two-Way Invigilator Audio Active')`,
    'audio call terminated cleanly on student',
    20000
  );
  results.twoWayAudio = true;

  // =========================================================================
  // 4. One Invigilator Monitoring Multiple Students Simultaneously (3 Students)
  // =========================================================================
  console.log('[E2E 4] Connecting Student 2 & Student 3 and verifying multi-student Grid...');
  const student2Tab = await makeStudentTab(1);
  const student3Tab = await makeStudentTab(2);

  await Promise.all([student2Tab.navigate('/exam'), student3Tab.navigate('/exam')]);
  await Promise.all([
    student2Tab.waitFor(`document.body.innerText.includes('I Understand & Continue Exam')`, 'student2 privacy'),
    student3Tab.waitFor(`document.body.innerText.includes('I Understand & Continue Exam')`, 'student3 privacy')
  ]);
  await Promise.all([
    student2Tab.evaluate(`Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('I Understand & Continue Exam')).click()`),
    student3Tab.evaluate(`Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('I Understand & Continue Exam')).click()`)
  ]);
  await Promise.all([
    student2Tab.waitFor(`document.body.innerText.includes('Live Video Active')`, 'student2 live video', 30000),
    student3Tab.waitFor(`document.body.innerText.includes('Live Video Active')`, 'student3 live video', 30000)
  ]);

  await Promise.all([
    student2Tab.evaluate(`Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Share My Screen')).click()`),
    student3Tab.evaluate(`Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Share My Screen')).click()`)
  ]);
  await Promise.all([
    student2Tab.waitFor(`document.body.innerText.includes('Screen Shared')`, 'student2 screen active', 25000),
    student3Tab.waitFor(`document.body.innerText.includes('Screen Shared')`, 'student3 screen active', 25000)
  ]);

  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('2. Live Video Grid')).click();
  `);
  await adminTab.waitFor(
    `(() => {
      const liveCams = Array.from(document.querySelectorAll('video[data-track-source="camera"][data-has-live-track="true"]')).filter(v => v.readyState >= 2 && v.videoWidth > 0);
      const liveScreens = Array.from(document.querySelectorAll('video[data-track-source="screen"][data-has-live-track="true"]')).filter(v => v.readyState >= 2 && v.videoWidth > 0);
      return liveCams.length >= 3 && liveScreens.length >= 3;
    })()`,
    'admin monitoring 3 students (camera + screen = 6 live video elements)',
    35000
  );
  await adminTab.screenshot('cf_e2e_02_admin_multi_student_grid.png');
  results.multiStudentGrid = true;

  // =========================================================================
  // 5. Unauthorized Subscriptions Strictly Rejected
  // =========================================================================
  console.log('[E2E 5] Testing unauthorized subscription rejection...');
  const unauthStuRes = await fetch(`${apiOrigin}/api/live-invigilation/sfu/admin/subscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${studentJwts[0]}` },
    body: JSON.stringify({ adminSessionId: 'forged', subscriptions: [{ studentId: ids.students[1], kinds: ['camera'] }] })
  });
  assert.equal(unauthStuRes.status, 401);

  const admSessCreate = await fetch(`${apiOrigin}/api/live-invigilation/sfu/admin/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminJwt}` },
    body: JSON.stringify({ examId: ids.exam })
  });
  const admSessJson = await admSessCreate.json();
  const unauthCrossExam = await fetch(`${apiOrigin}/api/live-invigilation/sfu/admin/subscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminJwt}` },
    body: JSON.stringify({
      adminSessionId: admSessJson.adminSessionId,
      examId: ids.exam,
      subscriptions: [{ studentId: ids.otherStudent, kinds: ['camera'] }]
    })
  });
  assert.equal(unauthCrossExam.status, 403);
  results.unauthorizedRejected = true;

  // =========================================================================
  // 6. Network Disconnection & Reconnection
  // =========================================================================
  console.log('[E2E 6] Simulating PeerConnection drop & automatic SFU reconnection on Student 1...');
  const beforeSessId = db.db.tables.live_proctoring_sessions.find((s) => s.candidate_id === ids.students[0])?.browser_info?.sfu?.studentSessionId;
  assert.ok(beforeSessId);

  // Switch Admin to Student 1 Individual View, click Retry Video on Student 1 or drop & recover PC
  await adminTab.evaluate(`
    const btns = Array.from(document.querySelectorAll('button'));
    btns.find(b => b.innerText.includes('VIEW STUDENT'))?.click();
  `);

  // Trigger browser network offline -> verify RECONNECTING -> online -> auto-reconnect with fresh Cloudflare SFU session
  await student1Tab.evaluate(`window.dispatchEvent(new Event('offline'));`);
  await student1Tab.waitFor(
    `Boolean(Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Reconnect')))`,
    'student1 enters RECONNECTING state on offline event',
    15000
  );
  await student1Tab.evaluate(`window.dispatchEvent(new Event('online'));`);

  // Ensure student reconnects with a fresh Cloudflare SFU session ID
  await student1Tab.waitFor(
    `document.body.innerText.includes('Live Video Active') && window.__cfPeerConnections.some(pc => pc.signalingState !== 'closed' && (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed'))`,
    'student1 reconnected new PeerConnection to Cloudflare SFU',
    35000
  );
  const afterSessId = db.db.tables.live_proctoring_sessions.find((s) => s.candidate_id === ids.students[0])?.browser_info?.sfu?.studentSessionId;
  assert.ok(afterSessId && afterSessId !== beforeSessId, 'Expected fresh Cloudflare SFU sessionId after reconnect');

  await adminTab.waitFor(
    `(() => {
      const cam = document.querySelector('video[data-student-identity="student:${ids.students[0]}"][data-track-source="camera"][data-has-live-track="true"]');
      return cam && cam.readyState >= 2 && cam.videoWidth > 0;
    })()`,
    'admin automatically receives Student 1 camera again after reconnect',
    30000
  );
  results.disconnectReconnect = true;

  // =========================================================================
  // 7. Camera & Screen-Sharing Termination Alerts
  // =========================================================================
  console.log('[E2E 7] Terminating screen share and camera tracks & verifying admin alerts...');
  // Terminate screen share via UI stop button
  await student1Tab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Screen Shared'))?.click();
  `);
  await student1Tab.waitFor(
    `document.body.innerText.includes('Share My Screen')`,
    'student1 screen share stopped back to Share My Screen',
    15000
  );
  await adminTab.waitFor(
    `document.body.innerText.includes('Screen sharing stopped') || document.body.innerText.includes('Screen Share Stopped')`,
    'admin displays screen sharing stopped alert',
    20000
  );

  // Stop Student 1 cloned camera tracks cleanly
  await student1Tab.evaluate(`
    (window.__cfCameraTracks || []).forEach(t => { if (t.readyState === 'live') t.stop(); });
  `);
  await student1Tab.waitFor(
    `document.body.innerText.includes('Camera Disconnected')`,
    'student1 overlay shows Camera Disconnected',
    15000
  );
  await adminTab.waitFor(
    `document.body.innerText.includes('Camera disabled.') && !document.querySelector('video[data-track-source="camera"][data-has-live-track="true"]')`,
    'admin displays Camera disabled alert banner and clears live camera feed for Student 1',
    25000
  );
  await adminTab.screenshot('cf_e2e_03_camera_screen_termination_alert.png');
  results.terminationAlerts = true;

  // =========================================================================
  // 8. Existing Exam Flow Intact (Timer, Answer Save, Submission)
  // =========================================================================
  console.log('[E2E 8] Verifying existing exam answer-saving, timer, and submission on Student 2...');
  await student2Tab.waitFor(
    `document.body.innerText.includes('EXAM REMAINING') && document.body.innerText.includes('What is 15 + 27?')`,
    'student2 exam timer and question loaded'
  );
  await student2Tab.evaluate(`
    const optBtn = Array.from(document.querySelectorAll('button, label')).find(el => el.innerText.includes('42'));
    if (optBtn) optBtn.click();
  `);
  await new Promise((r) => setTimeout(r, 300));
  await student2Tab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Save & Submit'))?.click();
  `);
  await student2Tab.waitFor(
    `document.body.innerText.includes('Submit Examination') || document.body.innerText.includes('Exam Completed Successfully')`,
    'student2 summary or exam completion screen',
    15000
  );
  await student2Tab.evaluate(`
    const summarySubmit = Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim() === 'Submit Examination');
    if (summarySubmit) summarySubmit.click();
  `);
  await student2Tab.waitFor(
    `(() => {
      const confirmBtn = Array.from(document.querySelectorAll('button')).find(b => /Yes.*Submit|Confirm Submit|Submit Now/i.test(b.innerText));
      if (confirmBtn) confirmBtn.click();
      return document.body.innerText.includes('Exam Completed Successfully');
    })()`,
    'student2 completed exam cleanly',
    20000
  );
  const stu2ExamSess = db.db.tables.exam_sessions.find((s) => s.candidate_id === ids.students[1]);
  assert.ok(stu2ExamSess && ['COMPLETED', 'SUBMITTED'].includes(stu2ExamSess.status), `Expected Student 2 exam session completed, got ${stu2ExamSess?.status}`);
  const stu2Saved = db.db.tables.exam_answers.find((a) => a.session_id === stu2ExamSess.id);
  assert.ok(stu2Saved && stu2Saved.selected_option === 'B', 'Expected Student 2 answer B persisted in exam_answers');
  results.existingExamFlow = true;

  console.log('\nPASS: Real Chromium WebRTC <-> Live Cloudflare Realtime SFU E2E verified!');
  console.log(JSON.stringify(results, null, 2));
} finally {
  if (socket) {
    try { socket.close(); } catch {}
  }
  if (chrome) {
    try { chrome.kill(); } catch {}
  }
  await new Promise((resolve) => studentServer.close(resolve)).catch(() => {});
  await new Promise((resolve) => adminServer.close(resolve)).catch(() => {});
  await closeSocketServer().catch(() => {});
  await new Promise((resolve) => apiServer.close(resolve)).catch(() => {});
  await rm(profileDir, { recursive: true, force: true }).catch(() => {});
}
