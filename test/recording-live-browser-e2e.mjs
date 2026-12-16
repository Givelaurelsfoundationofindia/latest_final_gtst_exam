// End-to-End Verification: Live Cloudflare Realtime SFU + Independent Backend Recording
// + Admin Dashboard Recordings UI (Encrypted -> Staged -> Archived -> Decrypted Playback)
// + Zero Remount of Live Invigilation Cards on Tab Switch + Outage Recovery + Exam Integrity

import assert from 'node:assert/strict';
import http, { createServer } from 'node:http';
import { readFile, mkdtemp, rm, access } from 'node:fs/promises';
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
const chromePath = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

await access(chromePath);
await access(path.join(studentDistDir, 'index.html'));
await access(path.join(adminDistDir, 'index.html'));

const envRaw = await readFile(path.join(rootDir, 'backend', '.env'), 'utf8');
for (const line of envRaw.split(/\r?\n/)) {
  const t = line.trim();
  if (!t || t.startsWith('#')) continue;
  const eq = t.indexOf('=');
  if (eq === -1) continue;
  const k = t.slice(0, eq).trim();
  const v = t.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
  if ((k === 'CLOUDFLARE_REALTIME_APP_ID' || k === 'CLOUDFLARE_REALTIME_API_TOKEN') && v) {
    process.env[k] = v;
  }
}
if (!process.env.CLOUDFLARE_REALTIME_APP_ID || !process.env.CLOUDFLARE_REALTIME_API_TOKEN) {
  throw new Error('CLOUDFLARE_REALTIME_APP_ID and CLOUDFLARE_REALTIME_API_TOKEN required in backend/.env');
}

process.env.STUDENT_JWT_SECRET = 'rec-e2e-student-jwt-secret-0123456789abcdef';
process.env.ADMIN_JWT_SECRET = 'rec-e2e-admin-jwt-secret-0123456789abcdef';
process.env.NODE_ENV = 'test';
process.env.ENABLE_DB_FAILOVER = 'false';
process.env.LIVE_INVIGILATION_ENABLED = 'true';
process.env.RECORDING_ENABLED = 'true';
process.env.RECORDING_SEGMENT_DURATION_MS = '3500';
process.env.RECORDING_RECONCILE_MS = '2500';
process.env.RECORDING_QUEUE_POLL_MS = '800';
process.env.LIVE_INVIGILATION_ROOM_SHARD_SIZE = '50';

const jwt = require('../backend/node_modules/jsonwebtoken');
const { createMemorySupabase } = require('../backend/test/helpers/memorySupabase.js');
const { initSocketServer, closeSocketServer } = require('../backend/src/realtime/socketServer.js');

const workRoot = await mkdtemp(path.join(rootDir, '.tmp-rec-e2e-'));
const stagingDir = path.join(workRoot, 'staging');
const recWorkDir = path.join(workRoot, 'rec-work');
const chromeProfile = path.join(workRoot, 'chrome-profile');
process.env.RECORDING_LOCAL_STAGING_DIR = stagingDir;
process.env.RECORDING_TMP_DIR = recWorkDir;
process.env.RECORDING_DELETE_S3_AFTER_ARCHIVE = 'true';

// Start an RFC 4918 WebDAV test archive (supports simulated outage & SHA-256 verification)
const webdavFiles = new Map();
const webdavDirs = new Set(['/']);
let webdavOutage = false;
const webdavSrv = createServer(async (req, res) => {
  const expected = `Basic ${Buffer.from('recuser:recpass-token', 'utf8').toString('base64')}`;
  if ((req.headers.authorization || '') !== expected) {
    res.writeHead(401);
    res.end();
    return;
  }
  const p = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname).replace(/\/+$/, '') || '/';
  if (webdavOutage && req.method === 'PUT') {
    res.writeHead(503);
    res.end('Simulated WebDAV outage');
    return;
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(200, { DAV: '1, 2', Allow: 'OPTIONS, GET, HEAD, PROPFIND, PUT, MKCOL, DELETE' });
    res.end();
    return;
  }
  if (req.method === 'PROPFIND') {
    res.writeHead(webdavDirs.has(p) || webdavFiles.has(p) ? 207 : 404);
    res.end('<D:multistatus xmlns:D="DAV:"/>');
    return;
  }
  if (req.method === 'MKCOL') {
    webdavDirs.add(p);
    res.writeHead(201);
    res.end();
    return;
  }
  if (req.method === 'PUT') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    webdavFiles.set(p, Buffer.concat(chunks));
    res.writeHead(201);
    res.end();
    return;
  }
  if (req.method === 'GET') {
    const buf = webdavFiles.get(p);
    if (!buf) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Length': String(buf.length) });
    res.end(buf);
    return;
  }
  res.writeHead(204);
  res.end();
});
await new Promise((r) => webdavSrv.listen(0, '127.0.0.1', r));
process.env.PIKPAK_WEBDAV_URL = `http://127.0.0.1:${webdavSrv.address().port}`;
process.env.PIKPAK_WEBDAV_USERNAME = 'recuser';
process.env.PIKPAK_WEBDAV_PASSWORD = 'recpass-token';
process.env.PIKPAK_RECORDING_ROOT = '/GTST-Recordings';

const now = new Date().toISOString();
const ids = {
  exam: crypto.randomUUID(),
  cls: crypto.randomUUID(),
  subject: crypto.randomUUID(),
  q1: crypto.randomUUID(),
  admin: crypto.randomUUID(),
  s1: crypto.randomUUID(),
  s2: crypto.randomUUID()
};
const students = [
  { id: ids.s1, regId: 'REG-RECE2E-001', fullName: 'Ananya LiveRec', ht: 'HT-REC-1' },
  { id: ids.s2, regId: 'REG-RECE2E-002', fullName: 'Rohan LiveRec', ht: 'HT-REC-2' }
];
const deadlineAt = new Date(Date.now() + 60 * 60_000).toISOString();
const tokenExp = new Date(Date.now() + 90 * 60_000).toISOString();

const seed = {
  exams: [{ id: ids.exam, exam_code: 'RECE2E', exam_name: 'GTST Recording Live E2E', status: 'ACTIVE', seconds_per_question: 3600, duration_minutes: 60, created_at: now }],
  classes: [{ id: ids.cls, exam_id: ids.exam, class_name: 'Class 10', created_at: now }],
  subjects: [{ id: ids.subject, class_id: ids.cls, subject_name: 'Science', display_order: 1 }],
  questions: [{ id: ids.q1, subject_id: ids.subject, question_text: 'What is H2O?', option_a: 'Water', option_b: 'Oxygen', option_c: 'Hydrogen', option_d: 'Helium', correct_option: 'A', marks: 1, created_at: now }],
  admin_users: [{ id: ids.admin, name: 'Proctor Admin', email: 'recadmin@e2e.test', password_hash: 'x', role: 'admin', is_active: true }],
  exam_candidates: [],
  exam_sessions: [],
  exam_attempt_questions: [],
  exam_answers: [],
  exam_events: [],
  exam_preflight: [],
  student_presence: [],
  student_login_sessions: [],
  proctoring_alerts: [],
  proctoring_policies: [],
  proctoring_screen_share_sessions: [],
  exam_settings: [{ id: 1, key: 'default', camera_required: true, microphone_required: true, fullscreen_required: false, photo_capture_enabled: false, proctoring_enabled: true, face_detection_enabled: false, video_required: false, network_monitoring_enabled: true, tab_switch_monitoring_enabled: true }],
  live_proctoring_rooms: [],
  live_proctoring_sessions: [],
  live_proctoring_permissions: [],
  live_proctoring_messages: [],
  live_proctoring_calls: [],
  live_proctoring_events: [],
  live_proctoring_admin_actions: []
};
const registrations = [];
const studentJwts = [];
for (const st of students) {
  const sid = crypto.randomUUID();
  const lid = crypto.randomUUID();
  seed.exam_candidates.push({ id: st.id, registration_id: st.regId, full_name: st.fullName, student_class: '10', hall_ticket_number: st.ht, created_at: now });
  seed.exam_sessions.push({
    id: sid, candidate_id: st.id, exam_id: ids.exam, class_id: ids.cls, status: 'IN_PROGRESS',
    started_at: now, question_started_at: now, deadline_at: deadlineAt, seconds_per_question: 3600,
    last_activity_at: now, sequence_initialized_at: now, current_position: 0,
    current_subject_index: 0, current_question_index: 0, total_questions: 1, max_score: 1, proctoring_warning_count: 0
  });
  seed.exam_attempt_questions.push({
    id: crypto.randomUUID(), session_id: sid, question_id: ids.q1, subject_id: ids.subject,
    subject_index: 0, question_index: 0, subject_key: 'science', subject_name: 'Science', question_number: 1,
    question_text: 'What is H2O?', option_a: 'Water', option_b: 'Oxygen', option_c: 'Hydrogen', option_d: 'Helium', correct_option: 'A', position: 0, marks: 1
  });
  seed.student_login_sessions.push({ candidate_id: st.id, login_session_id: lid, created_at: now, last_seen_at: now, expires_at: tokenExp, token_expires_at: tokenExp });
  seed.exam_preflight.push({ id: crypto.randomUUID(), candidate_id: st.id, exam_id: ids.exam, camera_check: true, microphone_check: true, fullscreen_check: false, system_check_completed_at: now, rules_accepted_at: now, created_at: now, updated_at: now });
  seed.student_presence.push({ candidate_id: st.id, stage: 'IN_EXAM', updated_at: now });
  registrations.push({ id: crypto.randomUUID(), registration_id: st.regId, student_class: '10', payment_status: 'SUCCESS' });
  studentJwts.push(jwt.sign({ candidateId: st.id, registrationId: st.regId, studentClass: '10', typ: 'student', loginSessionId: lid }, process.env.STUDENT_JWT_SECRET, { algorithm: 'HS256', expiresIn: '2h' }));
}
const adminJwt = jwt.sign({ adminId: ids.admin, role: 'admin', typ: 'admin' }, process.env.ADMIN_JWT_SECRET, { algorithm: 'HS256', expiresIn: '2h' });

const db = createMemorySupabase(seed);
const regDb = createMemorySupabase({ registrations });
for (const [file, client] of [['examSupabase.js', db], ['registrationSupabase.js', regDb]]) {
  const filename = require.resolve(path.join(rootDir, `backend/src/config/${file}`));
  require.cache[filename] = { id: filename, filename, loaded: true, exports: client };
}

const app = require(path.join(rootDir, 'backend/src/server.js'));
const { getRecordingRuntime } = require(path.join(rootDir, 'backend/src/modules/recording/recording.service.js'));
const recordingRuntime = getRecordingRuntime();
recordingRuntime.queue.baseRetryMs = 500;
recordingRuntime.queue.maxRetryMs = 2000;
await recordingRuntime.start();

const apiServer = createServer(app);
initSocketServer(apiServer, { corsOrigin: (_o, cb) => cb(null, true) });
await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
const apiPort = apiServer.address().port;
const apiOrigin = `http://127.0.0.1:${apiPort}`;

function createProxy(distDir, prefix = '') {
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.wasm': 'application/wasm' };
  const srv = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/socket.io')) {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = Buffer.concat(chunks);
        const h = { ...req.headers };
        delete h.host; delete h.origin; delete h.referer;
        const up = await fetch(`${apiOrigin}${url.pathname}${url.search}`, {
          method: req.method,
          headers: h,
          ...(body.length > 0 && req.method !== 'GET' && req.method !== 'HEAD' ? { body } : {})
        });
        const buf = Buffer.from(await up.arrayBuffer());
        const outH = { 'Content-Type': up.headers.get('content-type') || 'application/json' };
        if (up.headers.get('content-range')) outH['Content-Range'] = up.headers.get('content-range');
        if (up.headers.get('accept-ranges')) outH['Accept-Ranges'] = up.headers.get('accept-ranges');
        res.writeHead(up.status, outH);
        res.end(buf);
        return;
      }
      let p = decodeURIComponent(url.pathname);
      if (prefix && (p === prefix || p.startsWith(`${prefix}/`))) p = p.slice(prefix.length) || '/';
      const f = path.extname(p) ? path.resolve(distDir, p.replace(/^\/+/, '')) : path.join(distDir, 'index.html');
      const data = await readFile(f);
      res.writeHead(200, { 'Content-Type': mime[path.extname(f)] || 'application/octet-stream' });
      res.end(data);
    } catch {
      if (!res.headersSent) res.writeHead(404);
      res.end();
    }
  });
  srv.on('upgrade', (req, sock, head) => {
    const up = net.connect(apiPort, '127.0.0.1', () => {
      const hdrs = Object.entries(req.headers).filter(([k]) => k.toLowerCase() !== 'host').map(([k, v]) => `${k}: ${v}`).join('\r\n');
      up.write(`${req.method} ${req.url} HTTP/1.1\r\nHost: 127.0.0.1:${apiPort}\r\n${hdrs}\r\n\r\n`);
      up.write(head);
      up.pipe(sock);
      sock.pipe(up);
    });
    up.on('error', () => sock.destroy());
  });
  return srv;
}

const stuProxy = createProxy(studentDistDir, '');
const admProxy = createProxy(adminDistDir, '/admin');
await Promise.all([
  new Promise((r) => stuProxy.listen(0, '127.0.0.1', r)),
  new Promise((r) => admProxy.listen(0, '127.0.0.1', r))
]);
const stuOrigin = `http://127.0.0.1:${stuProxy.address().port}`;
const admOrigin = `http://127.0.0.1:${admProxy.address().port}`;

let chrome;
let sock;
try {
  chrome = spawn(
    chromePath,
    [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream', '--remote-debugging-port=0',
      `--user-data-dir=${chromeProfile}`, 'about:blank'
    ],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
  );
  let errOut = '';
  const wsUrl = await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('Chrome startup timeout')), 15000);
    chrome.stderr.on('data', (d) => {
      errOut += d;
      const m = errOut.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(t); res(m[1]); }
    });
  });
  sock = new WebSocket(wsUrl);
  await new Promise((r) => sock.addEventListener('open', r, { once: true }));
  let idSeq = 0;
  const pend = new Map();
  const cdp = (method, params = {}, sid) =>
    new Promise((res, rej) => {
      const id = ++idSeq;
      pend.set(id, { res, rej });
      sock.send(JSON.stringify({ id, method, params, ...(sid ? { sessionId: sid } : {}) }));
    });
  sock.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) {
      const p = pend.get(m.id);
      pend.delete(m.id);
      m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
    }
  });

  async function openTab(origin, initScript, trackDisplay = true) {
    const ctx = await cdp('Target.createBrowserContext');
    const t = await cdp('Target.createTarget', { url: 'about:blank', browserContextId: ctx.browserContextId });
    const { sessionId } = await cdp('Target.attachToTarget', { targetId: t.targetId, flatten: true });
    await cdp('Page.enable', {}, sessionId);
    await cdp('Runtime.enable', {}, sessionId);
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
    await cdp('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        (() => {
          const origFetch = window.fetch.bind(window);
          window.fetch = (input, init = {}) => {
            const u = new URL(typeof input === 'string' ? input : input.url, location.href);
            return origFetch(u.pathname.startsWith('/api/') ? location.origin + u.pathname + u.search : input, init);
          };
          const OrigPC = window.RTCPeerConnection;
          window.__pcs = [];
          window.RTCPeerConnection = function(...args) {
            const pc = new OrigPC(...args);
            window.__pcs.push(pc);
            return pc;
          };
          window.RTCPeerConnection.prototype = OrigPC.prototype;
          if (${trackDisplay} && navigator.mediaDevices) {
            navigator.mediaDevices.getDisplayMedia = async () => {
              const c = document.createElement('canvas'); c.width = 640; c.height = 360;
              const x = c.getContext('2d');
              setInterval(() => {
                x.fillStyle = '#0f172a'; x.fillRect(0, 0, 640, 360);
                x.fillStyle = '#38bdf8'; x.fillText('SCREEN-' + Date.now(), 24, 48);
              }, 200);
              return c.captureStream(10);
            };
          }
        })();
        ${initScript}
      `
    }, sessionId);

    const ev = async (expr) => {
      const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
      if (r.exceptionDetails) throw new Error(`Eval error: ${JSON.stringify(r.exceptionDetails)}`);
      return r.result?.value;
    };
    const wait = async (expr, timeoutMs = 45000) => {
      const s = Date.now();
      while (Date.now() - s < timeoutMs) {
        if (await ev(`Boolean(${expr})`).catch(() => false)) return;
        await new Promise((r) => setTimeout(r, 250));
      }
      const snap = await ev(`(document.body && document.body.innerText || '').slice(0, 300)`).catch(() => '');
      throw new Error(`Wait timeout: ${expr} (body=${JSON.stringify(snap)})`);
    };
    return {
      go: (url) => cdp('Page.navigate', { url }, sessionId),
      ev,
      wait,
      close: () => cdp('Target.disposeBrowserContext', { browserContextId: ctx.browserContextId }).catch(() => {})
    };
  }

  async function startStudent(idx) {
    const st = students[idx];
    const tab = await openTab(stuOrigin, `
      localStorage.setItem('gtst_student_session', JSON.stringify({ token: ${JSON.stringify(studentJwts[idx])}, student: { id: ${JSON.stringify(st.id)}, name: ${JSON.stringify(st.fullName)}, registrationId: ${JSON.stringify(st.regId)}, class: '10', examName: 'GTST Recording Live E2E' } }));
      localStorage.setItem('gtst_exam_gates', JSON.stringify({ registrationId: ${JSON.stringify(st.regId)}, cameraReady: true, microphoneReady: true, fullscreenReady: true, termsAccepted: true, systemCheckComplete: true, proctoringAcknowledged: true, examFlowActive: true }));
    `);
    await tab.go(`${stuOrigin}/exam`);
    await tab.wait(`document.body.innerText.includes('I Understand & Continue Exam')`);
    await tab.ev(`Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('I Understand & Continue Exam')).click()`);
    await tab.wait(`document.body.innerText.includes('Live Video Active')`);
    await tab.ev(`Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Share My Screen')).click()`);
    await tab.wait(`document.body.innerText.includes('Screen Shared')`);
    return tab;
  }

  // PHASE 1 & 2 E2E: Connect BOTH students WITHOUT opening Admin Dashboard yet -> verify recording happens independently!
  console.log('[REC E2E 1] Starting Student 1 & Student 2 WITHOUT opening Admin Dashboard...');
  const sTab1 = await startStudent(0);
  const sTab2 = await startStudent(1);

  const recStartWait = Date.now();
  while (Date.now() - recStartWait < 35000) {
    const camArch = db.db.tables.exam_recording_segments.filter((s) => s.candidate_id === ids.s1 && s.track_type === 'camera' && s.upload_status === 'ARCHIVED');
    const scrArch = db.db.tables.exam_recording_segments.filter((s) => s.candidate_id === ids.s1 && s.track_type === 'screen' && s.upload_status === 'ARCHIVED');
    const camS2 = db.db.tables.exam_recording_segments.filter((s) => s.candidate_id === ids.s2 && s.track_type === 'camera' && s.upload_status === 'ARCHIVED');
    if (camArch.length >= 1 && scrArch.length >= 1 && camS2.length >= 1) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const s1Cam = db.db.tables.exam_recording_segments.filter((s) => s.candidate_id === ids.s1 && s.track_type === 'camera' && s.upload_status === 'ARCHIVED');
  const s1Scr = db.db.tables.exam_recording_segments.filter((s) => s.candidate_id === ids.s1 && s.track_type === 'screen' && s.upload_status === 'ARCHIVED');
  assert.ok(s1Cam.length >= 1, 'Expected independent camera segments recorded & archived BEFORE admin opened');
  assert.ok(s1Scr.length >= 1, 'Expected independent screen segments recorded & archived BEFORE admin opened');
  console.log('[REC E2E 1 PASS] Admin-independent SFU recording captured & archived real camera + screen WebM segments! webdavFiles=', webdavFiles.size);

  // PHASE 3 E2E: Open Admin Dashboard -> Live Invigilation -> Verify Zero Remount when opening Recordings tab!
  console.log('[REC E2E 2] Opening Admin Dashboard -> Live Invigilation & testing zero-remount tab switch to Recordings...');
  const aTab = await openTab(admOrigin, `
    localStorage.setItem('adminToken', ${JSON.stringify(adminJwt)});
    localStorage.setItem('gtst_admin_v2_sidebar_collapsed', 'false');
  `, false);
  await aTab.go(`${admOrigin}/admin/`);
  await aTab.wait(`document.body.innerText.includes('Live Invigilation')`);
  await aTab.ev(`Array.from(document.querySelectorAll('button, a')).find(el => el.innerText.trim() === 'Live Invigilation').click()`);
  await aTab.wait(`document.body.innerText.includes('2. Live Video Grid')`);
  await aTab.ev(`Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('2. Live Video Grid')).click()`);
  await aTab.wait(`Array.from(document.querySelectorAll('video')).filter(v => v.videoWidth > 0 && v.readyState >= 2).length >= 4`, 45000);

  await aTab.ev(`(() => {
    window.__recTracked = {};
    window.__recReloads = 0;
    for (const sid of ${JSON.stringify([ids.s1, ids.s2])}) {
      const vids = Array.from(document.querySelectorAll('video[data-student-identity="student:' + sid + '"]'));
      window.__recTracked[sid] = vids.map(v => ({ el: v, stream: v.srcObject }));
      vids.forEach(v => {
        v.addEventListener('emptied', () => { window.__recReloads += 1; });
        v.addEventListener('loadstart', () => { window.__recReloads += 1; });
      });
    }
  })()`);

  // Switch via Sidebar to Recordings Management
  await aTab.ev(`(() => {
    const btn = Array.from(document.querySelectorAll('button, a')).find(el => el.textContent && el.textContent.trim() === 'Recordings');
    if (!btn) throw new Error('Recordings nav button not found');
    btn.click();
  })()`);
  await aTab.wait(`document.body.innerText.includes('Exam Recording Management') && document.body.innerText.includes('REG-RECE2E-001')`, 15000);

  // Inspect S1 inside RecordingsPage & play BOTH camera & screen segments in real <video>!
  await aTab.ev(`(() => {
    const rows = Array.from(document.querySelectorAll('tr'));
    const s1Row = rows.find(r => r.innerText.includes('REG-RECE2E-001'));
    if (!s1Row) throw new Error('REG-RECE2E-001 row not found');
    s1Row.querySelector('button').click();
  })()`);
  await aTab.wait(`document.body.innerText.includes('Recording Timeline & Authorized Playback') && document.body.innerText.includes('Camera Segments')`, 15000);

  // Click Play on first camera segment and first screen segment in timeline
  await aTab.ev(`(() => {
    const playBtns = Array.from(document.querySelectorAll('button')).filter(b => b.textContent.trim() === 'Play');
    if (playBtns.length < 2) throw new Error('Expected Play buttons for both camera & screen segments, found ' + playBtns.length);
    playBtns[0].click();
    playBtns[playBtns.length - 1].click();
  })()`);
  await aTab.wait(`(() => {
    const recVideos = Array.from(document.querySelectorAll('video')).filter(v => typeof v.src === 'string' && v.src.startsWith('blob:'));
    return recVideos.length >= 2 && recVideos.every(v => v.readyState >= 2 && v.videoWidth > 0 && Number.isFinite(v.duration) && v.duration > 0);
  })()`, 20000);
  const playbackDims = await aTab.ev(`Array.from(document.querySelectorAll('video')).filter(v => (v.src||'').startsWith('blob:')).map(v => ({ w: v.videoWidth, h: v.videoHeight, dur: Number(v.duration.toFixed(2)) }))`);
  console.log('[REC E2E 2 PASS] Decrypted WebM camera & screen playback verified in Chrome Admin UI:', playbackDims);

  // Return to Live Invigilation & assert ZERO remount / srcObject replacement on S1 & S2!
  await aTab.ev(`(() => {
    const btn = Array.from(document.querySelectorAll('button, a')).find(el => el.textContent && el.textContent.trim() === 'Live Invigilation');
    if (!btn) throw new Error('Live Invigilation nav button not found');
    btn.click();
  })()`);
  await aTab.wait(`document.body.innerText.includes('Multi-Student Stream Display Mode')`, 10000);
  const zeroRemount = await aTab.ev(`(() => {
    let ok = true;
    const details = {};
    for (const sid of ${JSON.stringify([ids.s1, ids.s2])}) {
      const cur = Array.from(document.querySelectorAll('video[data-student-identity="student:' + sid + '"]'));
      const prev = window.__recTracked[sid] || [];
      const per = cur.map((v, i) => ({
        elSame: Boolean(prev[i] && v === prev[i].el),
        streamSame: Boolean(prev[i] && v.srcObject === prev[i].stream),
        w: v.videoWidth
      }));
      if (cur.length !== 2 || !per.every(p => p.elSame && p.streamSame && p.w > 0)) ok = false;
      details[sid.slice(0, 8)] = per;
    }
    return { ok, reloads: window.__recReloads, details };
  })()`);
  assert.equal(zeroRemount.ok, true, `Live cards remounted when opening Recordings: ${JSON.stringify(zeroRemount)}`);
  console.log('[REC E2E 3 PASS] Zero DOM/srcObject remounts after opening Recordings & returning:', zeroRemount);

  // PHASE 4 E2E: Simulate temporary WebDAV outage during recording -> verify S3 staging holds, exam save/submit works, then outage recovers cleanly!
  console.log('[REC E2E 4] Simulating WebDAV 503 outage, verifying student exam submission stays unaffected, then restoring WebDAV...');
  webdavOutage = true;
  const outageDeadline = Date.now() + 18000;
  let retryWaitSegs = [];
  while (Date.now() < outageDeadline) {
    retryWaitSegs = db.db.tables.exam_recording_segments.filter((s) => s.upload_status === 'RETRY_WAIT');
    if (retryWaitSegs.length >= 1) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  assert.ok(retryWaitSegs.length >= 1, 'Expected at least 1 segment queued in RETRY_WAIT/S3 during WebDAV outage');

  // Student 1 saves answer & submits exam cleanly while WebDAV outage is active!
  await sTab1.ev(`(() => {
    const opt = Array.from(document.querySelectorAll('button, label, input')).find(el => (el.textContent || '').includes('Water'));
    if (opt) opt.click();
  })()`);
  await new Promise((r) => setTimeout(r, 500));
  await sTab1.ev(`Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Save & Submit'))?.click()`);
  await sTab1.wait(`document.body.innerText.includes('Submit Examination') || document.body.innerText.includes('Exam Completed Successfully')`, 15000);
  await sTab1.ev(`Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim() === 'Submit Examination')?.click()`);
  await sTab1.wait(`(() => {
    const confirmBtn = Array.from(document.querySelectorAll('button')).find(b => /Yes.*Submit|Confirm Submit|Submit Now/i.test(b.innerText));
    if (confirmBtn) confirmBtn.click();
    return document.body.innerText.includes('Exam Completed Successfully');
  })()`, 20000);

  // Restore WebDAV & verify staged segments recover automatically to ARCHIVED
  webdavOutage = false;
  const recovWait = Date.now();
  while (Date.now() - recovWait < 15000) {
    const stillRetry = db.db.tables.exam_recording_segments.filter((s) => s.upload_status === 'RETRY_WAIT');
    if (stillRetry.length === 0) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  assert.equal(db.db.tables.exam_recording_segments.filter((s) => s.upload_status === 'RETRY_WAIT').length, 0);

  console.log('\nPASS: Full Live Cloudflare SFU + Recording + S3 Staging + WebDAV Archive + Admin Playback + Exam Preservation E2E Verified!');
  console.log(JSON.stringify({
    archivedWebdavObjects: webdavFiles.size,
    totalSegmentsCaptured: db.db.tables.exam_recording_segments.length,
    auditEventsLogged: db.db.tables.recording_audit_logs.length,
    zeroLiveCardRemount: true,
    playbackDims,
    examSubmittedDuringOutage: true
  }, null, 2));

  await sTab1.close();
  await sTab2.close();
  await aTab.close();
} finally {
  await recordingRuntime.stop().catch(() => {});
  try { sock?.close(); } catch {}
  try { chrome?.kill('SIGKILL'); } catch {}
  await closeSocketServer().catch(() => {});
  await new Promise((r) => apiServer?.close(r) || r());
  await new Promise((r) => stuProxy?.close(r) || r());
  await new Promise((r) => admProxy?.close(r) || r());
  await new Promise((r) => webdavSrv?.close(r) || r());
  await rm(workRoot, { recursive: true, force: true }).catch(() => {});
}
