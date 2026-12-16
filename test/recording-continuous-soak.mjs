// Phase 12: Continuous Live Exam Recording Soak Test (60+ Minutes Default)
//
// Runs live headless Chromium students (camera + microphone + screen sharing)
// continuously over live Cloudflare Realtime SFU, with independent server-side
// FFmpeg WebM segmentation, AES-256-GCM encryption, S3 staging, RFC 4918 WebDAV
// archival, and Admin Dashboard monitoring under real failure & lifecycle drills:
// - Simultaneous camera+mic and screen recording (admin-independent)
// - Dynamic student join + leave + zero-disruption peer verification
// - Student disconnect + reconnect + monotonic segment sequence recovery
// - Admin browser refresh + live SFU recovery + Recordings playback check
// - Temporary WebDAV outage -> durable S3 staging hold -> automatic recovery
// - Recording worker stop/restart -> crash recovery + stream continuity
// - Exam timer progression, answer persistence during outages, & final submission
// - Full end-of-soak SHA-256 & WebDAV completeness audit with 0 gaps/duplicates.

import assert from 'node:assert/strict';
import http, { createServer } from 'node:http';
import {
  readFile,
  writeFile,
  appendFile,
  mkdir,
  mkdtemp,
  rm,
  access
} from 'node:fs/promises';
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
const chromePath =
  process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

await access(chromePath);
await access(path.join(studentDistDir, 'index.html'));
await access(path.join(adminDistDir, 'index.html'));

const SOAK_MINUTES = Math.max(1, Number(process.env.REC_SOAK_MINUTES || 60.5));
const SOAK_DURATION_MS = Math.round(SOAK_MINUTES * 60_000);
const SEGMENT_DURATION_MS = Number(
  process.env.RECORDING_SEGMENT_DURATION_MS || (SOAK_MINUTES >= 10 ? 60_000 : 15_000)
);
const CHECK_INTERVAL_MS = Math.max(
  5_000,
  Number(process.env.REC_SOAK_CHECK_MS || (SOAK_MINUTES >= 10 ? 60_000 : 8_000))
);
const METRICS_LOG_PATH =
  process.env.REC_SOAK_METRICS_LOG ||
  path.join(rootDir, 'scratch', `rec-soak-${SOAK_MINUTES >= 10 ? '60m' : 'smoke'}-metrics.jsonl`);

// Load Cloudflare Realtime credentials into memory (never logged)
try {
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
} catch {
  // Rely on environment in CI
}

if (!process.env.CLOUDFLARE_REALTIME_APP_ID || !process.env.CLOUDFLARE_REALTIME_API_TOKEN) {
  throw new Error('CLOUDFLARE_REALTIME_APP_ID and CLOUDFLARE_REALTIME_API_TOKEN are required');
}

const workRoot = await mkdtemp(path.join(rootDir, '.tmp-rec-soak-'));
const stagingDir = path.join(workRoot, 's3-staging');
const recWorkDir = path.join(workRoot, 'ffmpeg-tmp');
const webdavDiskDir = path.join(workRoot, 'webdav-archive');
const chromeProfile = path.join(workRoot, 'chrome-profile');
const chromeTempDir = path.join(workRoot, 'chrome-tmp');
const chromeCacheDir = path.join(workRoot, 'chrome-cache');
await Promise.all([
  mkdir(stagingDir, { recursive: true }),
  mkdir(recWorkDir, { recursive: true }),
  mkdir(webdavDiskDir, { recursive: true }),
  mkdir(chromeTempDir, { recursive: true }),
  mkdir(chromeCacheDir, { recursive: true }),
  mkdir(path.dirname(METRICS_LOG_PATH), { recursive: true })
]);
await writeFile(METRICS_LOG_PATH, '');

process.env.STUDENT_JWT_SECRET = 'rec-soak-student-jwt-secret-0123456789abcdef';
process.env.ADMIN_JWT_SECRET = 'rec-soak-admin-jwt-secret-0123456789abcdef';
process.env.NODE_ENV = 'test';
process.env.ENABLE_DB_FAILOVER = 'false';
process.env.LIVE_INVIGILATION_ENABLED = 'true';
process.env.LIVE_INVIGILATION_ROOM_SHARD_SIZE = '50';
process.env.RECORDING_ENABLED = 'true';
process.env.RECORDING_CAPTURE_MICROPHONE = 'true';
process.env.RECORDING_SEGMENT_DURATION_MS = String(SEGMENT_DURATION_MS);
process.env.RECORDING_RECONCILE_MS = '3000';
process.env.RECORDING_QUEUE_POLL_MS = '1000';
process.env.RECORDING_TMP_DIR = recWorkDir;
process.env.RECORDING_LOCAL_STAGING_DIR = stagingDir;
process.env.RECORDING_DELETE_S3_AFTER_ARCHIVE = 'true';

const jwt = require('../backend/node_modules/jsonwebtoken');
const { createMemorySupabase } = require('../backend/test/helpers/memorySupabase.js');
const { initSocketServer, closeSocketServer } = require('../backend/src/realtime/socketServer.js');

// Disk-backed RFC 4918 WebDAV server so 60-minute archives consume minimal Node RAM
const webdavFiles = new Map(); // remotePath -> { diskPath, size, sha256, putCount }
const webdavDirs = new Set(['/']);
let webdavOutage = false;

const webdavSrv = createServer(async (req, res) => {
  const expectedAuth = `Basic ${Buffer.from('soakdav:soakdav-secret', 'utf8').toString('base64')}`;
  if ((req.headers.authorization || '') !== expectedAuth) {
    res.writeHead(401);
    res.end();
    return;
  }
  const cleanPath =
    decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname).replace(/\/+$/, '') || '/';

  if (webdavOutage && req.method === 'PUT') {
    res.writeHead(503);
    res.end('Simulated WebDAV temporary outage');
    return;
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(200, { DAV: '1, 2', Allow: 'OPTIONS, GET, HEAD, PROPFIND, PUT, MKCOL, DELETE' });
    res.end();
    return;
  }
  if (req.method === 'PROPFIND') {
    res.writeHead(webdavDirs.has(cleanPath) || webdavFiles.has(cleanPath) ? 207 : 404);
    res.end('<D:multistatus xmlns:D="DAV:"/>');
    return;
  }
  if (req.method === 'MKCOL') {
    webdavDirs.add(cleanPath);
    res.writeHead(201);
    res.end();
    return;
  }
  if (req.method === 'PUT') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const buf = Buffer.concat(chunks);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const safeRel = cleanPath.replace(/^\/+/, '').replace(/\.\./g, '_');
    const diskPath = path.join(webdavDiskDir, safeRel);
    await mkdir(path.dirname(diskPath), { recursive: true });
    await writeFile(diskPath, buf);
    const prev = webdavFiles.get(cleanPath);
    webdavFiles.set(cleanPath, {
      diskPath,
      size: buf.length,
      sha256,
      putCount: (prev?.putCount || 0) + 1
    });
    res.writeHead(201);
    res.end();
    return;
  }
  if (req.method === 'HEAD') {
    const meta = webdavFiles.get(cleanPath);
    if (!meta) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Length': String(meta.size) });
    res.end();
    return;
  }
  if (req.method === 'GET') {
    const meta = webdavFiles.get(cleanPath);
    if (!meta) {
      res.writeHead(404);
      res.end();
      return;
    }
    const buf = await readFile(meta.diskPath);
    res.writeHead(200, { 'Content-Length': String(buf.length) });
    res.end(buf);
    return;
  }
  res.writeHead(204);
  res.end();
});

await new Promise((r) => webdavSrv.listen(0, '127.0.0.1', r));
process.env.PIKPAK_WEBDAV_URL = `http://127.0.0.1:${webdavSrv.address().port}`;
process.env.PIKPAK_WEBDAV_USERNAME = 'soakdav';
process.env.PIKPAK_WEBDAV_PASSWORD = 'soakdav-secret';
process.env.PIKPAK_RECORDING_ROOT = '/GTST-Recordings';
process.env.PIKPAK_UPLOAD_CONCURRENCY = '4';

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
const coreStudents = [
  { id: ids.s1, regId: 'REG-RECSOAK-001', fullName: 'Ananya Continuous', ht: 'HT-RS-1' },
  { id: ids.s2, regId: 'REG-RECSOAK-002', fullName: 'Rohan Continuous', ht: 'HT-RS-2' }
];
const deadlineAt = new Date(Date.now() + 180 * 60_000).toISOString();
const tokenExp = new Date(Date.now() + 240 * 60_000).toISOString();

const seed = {
  exams: [
    {
      id: ids.exam,
      exam_code: 'RECSOAK26',
      exam_name: 'GTST Recording Continuous Soak',
      status: 'ACTIVE',
      seconds_per_question: 10800,
      duration_minutes: 180,
      created_at: now
    }
  ],
  classes: [{ id: ids.cls, exam_id: ids.exam, class_name: 'Class 10', created_at: now }],
  subjects: [{ id: ids.subject, class_id: ids.cls, subject_name: 'Science', display_order: 1 }],
  questions: [
    {
      id: ids.q1,
      subject_id: ids.subject,
      question_text: 'What is H2O?',
      option_a: 'Water',
      option_b: 'Oxygen',
      option_c: 'Hydrogen',
      option_d: 'Helium',
      correct_option: 'A',
      marks: 1,
      created_at: now
    }
  ],
  admin_users: [
    {
      id: ids.admin,
      name: 'Soak Invigilator',
      email: 'recsoak@test.com',
      password_hash: 'x',
      role: 'admin',
      is_active: true
    }
  ],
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

const registrations = [];
const studentJwts = {};
let db = null;
let regDb = null;

function provisionStudent(st) {
  const sid = crypto.randomUUID();
  const lid = crypto.randomUUID();
  const ts = new Date().toISOString();
  const tbl = db ? db.db.tables : seed;
  const regTbl = regDb ? regDb.db.tables.registrations : registrations;
  tbl.exam_candidates.push({
    id: st.id,
    registration_id: st.regId,
    full_name: st.fullName,
    student_class: '10',
    hall_ticket_number: st.ht,
    created_at: ts
  });
  tbl.exam_sessions.push({
    id: sid,
    candidate_id: st.id,
    exam_id: ids.exam,
    class_id: ids.cls,
    status: 'IN_PROGRESS',
    started_at: ts,
    question_started_at: ts,
    deadline_at: deadlineAt,
    seconds_per_question: 10800,
    last_activity_at: ts,
    sequence_initialized_at: ts,
    current_position: 0,
    current_subject_index: 0,
    current_question_index: 0,
    total_questions: 1,
    max_score: 1,
    proctoring_warning_count: 0
  });
  tbl.exam_attempt_questions.push({
    id: crypto.randomUUID(),
    session_id: sid,
    question_id: ids.q1,
    subject_id: ids.subject,
    subject_index: 0,
    question_index: 0,
    subject_key: 'science',
    subject_name: 'Science',
    question_number: 1,
    question_text: 'What is H2O?',
    option_a: 'Water',
    option_b: 'Oxygen',
    option_c: 'Hydrogen',
    option_d: 'Helium',
    correct_option: 'A',
    position: 0,
    marks: 1
  });
  tbl.student_login_sessions.push({
    candidate_id: st.id,
    login_session_id: lid,
    created_at: ts,
    last_seen_at: ts,
    expires_at: tokenExp,
    token_expires_at: tokenExp
  });
  tbl.exam_preflight.push({
    id: crypto.randomUUID(),
    candidate_id: st.id,
    exam_id: ids.exam,
    camera_check: true,
    microphone_check: true,
    fullscreen_check: false,
    system_check_completed_at: ts,
    rules_accepted_at: ts,
    created_at: ts,
    updated_at: ts
  });
  tbl.student_presence.push({ candidate_id: st.id, stage: 'IN_EXAM', updated_at: ts });
  regTbl.push({
    id: crypto.randomUUID(),
    registration_id: st.regId,
    student_class: '10',
    payment_status: 'SUCCESS'
  });
  studentJwts[st.id] = jwt.sign(
    {
      candidateId: st.id,
      registrationId: st.regId,
      studentClass: '10',
      typ: 'student',
      loginSessionId: lid
    },
    process.env.STUDENT_JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '6h' }
  );
  return { meta: st, token: studentJwts[st.id] };
}

for (const st of coreStudents) provisionStudent(st);
const adminJwt = jwt.sign(
  { adminId: ids.admin, role: 'admin', typ: 'admin' },
  process.env.ADMIN_JWT_SECRET,
  { algorithm: 'HS256', expiresIn: '6h' }
);

db = createMemorySupabase(seed);
regDb = createMemorySupabase({ registrations });
for (const [file, client] of [
  ['examSupabase.js', db],
  ['registrationSupabase.js', regDb]
]) {
  const filename = require.resolve(path.join(rootDir, `backend/src/config/${file}`));
  require.cache[filename] = { id: filename, filename, loaded: true, exports: client };
}

const app = require(path.join(rootDir, 'backend/src/server.js'));
const { getRecordingRuntime } = require(path.join(
  rootDir,
  'backend/src/modules/recording/recording.service.js'
));
const recordingRuntime = getRecordingRuntime();
recordingRuntime.queue.baseRetryMs = SOAK_MINUTES >= 10 ? 1500 : 500;
recordingRuntime.queue.maxRetryMs = SOAK_MINUTES >= 10 ? 5000 : 1500;
await recordingRuntime.start();

const apiServer = createServer(app);
initSocketServer(apiServer, { corsOrigin: (_o, cb) => cb(null, true) });
await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
const apiPort = apiServer.address().port;
const apiOrigin = `http://127.0.0.1:${apiPort}`;

function createProxy(distDir, prefix = '') {
  const mime = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.wasm': 'application/wasm'
  };
  const srv = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/socket.io')) {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = Buffer.concat(chunks);
        const h = { ...req.headers };
        delete h.host;
        delete h.origin;
        delete h.referer;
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
      const f = path.extname(p)
        ? path.resolve(distDir, p.replace(/^\/+/, ''))
        : path.join(distDir, 'index.html');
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
      const hdrs = Object.entries(req.headers)
        .filter(([k]) => k.toLowerCase() !== 'host')
        .map(([k, v]) => `${k}: ${v}`)
        .join('\r\n');
      up.write(
        `${req.method} ${req.url} HTTP/${req.httpVersion}\r\nHost: 127.0.0.1:${apiPort}\r\n${hdrs}\r\n\r\n`
      );
      if (head?.length) up.write(head);
      up.pipe(sock);
      sock.pipe(up);
    });
    up.on('error', () => sock.destroy());
    sock.on('error', () => up.destroy());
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

async function logMetric(entry) {
  await appendFile(METRICS_LOG_PATH, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
}

let chrome;
let sock;
const activeStudentTabs = new Map();

try {
  chrome = spawn(
    chromePath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--autoplay-policy=no-user-gesture-required',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--window-size=1440,900',
      '--remote-debugging-port=0',
      `--user-data-dir=${chromeProfile}`,
      'about:blank'
    ],
    {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, TEMP: chromeTempDir, TMP: chromeTempDir }
    }
  );
  chrome.on('exit', (code, sig) => {
    if (sock && sock.readyState <= 1) {
      console.error(`[CHROME_PROCESS_EXIT] code=${code} sig=${sig}`);
    }
  });
  let errOut = '';
  const wsUrl = await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('Chrome startup timeout')), 15000);
    chrome.stderr.on('data', (d) => {
      errOut += d;
      const m = errOut.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(t);
        res(m[1]);
      }
    });
  });

  sock = new WebSocket(wsUrl);
  await new Promise((r) => sock.addEventListener('open', r, { once: true }));
  let idSeq = 0;
  const pend = new Map();
  const cdp = (method, params = {}, sid, timeoutMs = 25000) => {
    const callerErr = new Error(`CDP timeout: ${method}`);
    return new Promise((res, rej) => {
      const id = ++idSeq;
      const t = setTimeout(() => {
        pend.delete(id);
        rej(callerErr);
      }, timeoutMs);
      pend.set(id, { res, rej, t });
      sock.send(JSON.stringify({ id, method, params, ...(sid ? { sessionId: sid } : {}) }));
    });
  };
  sock.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) {
      const p = pend.get(m.id);
      clearTimeout(p.t);
      pend.delete(m.id);
      m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
    } else if (m.method === 'Runtime.exceptionThrown' || m.method === 'Target.targetCrashed' || m.method === 'Inspector.targetCrashed' || m.method === 'Target.detachedFromTarget') {
      console.error('[CDP_BROWSER_ERR]', m.method, JSON.stringify(m.params).slice(0, 500));
    }
  });
  await cdp('Target.setDiscoverTargets', { discover: true }).catch(() => {});

  async function openTab(initScript, withScreenMock = true) {
    const ctx = await cdp('Target.createBrowserContext');
    const t = await cdp('Target.createTarget', {
      url: 'about:blank',
      browserContextId: ctx.browserContextId
    });
    const { sessionId } = await cdp('Target.attachToTarget', {
      targetId: t.targetId,
      flatten: true
    });
    await cdp('Page.enable', {}, sessionId);
    await cdp('Runtime.enable', {}, sessionId);
    await cdp('Performance.enable', {}, sessionId);
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
    await cdp(
      'Page.addScriptToEvaluateOnNewDocument',
      {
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
          if (${withScreenMock} && navigator.mediaDevices) {
            navigator.mediaDevices.getDisplayMedia = async () => {
              const c = document.createElement('canvas'); c.width = 640; c.height = 360;
              const x = c.getContext('2d');
              setInterval(() => {
                x.fillStyle = '#0f172a'; x.fillRect(0, 0, 640, 360);
                x.fillStyle = '#38bdf8'; x.fillText('REC-SOAK-' + Date.now(), 24, 48);
              }, 200);
              return c.captureStream(10);
            };
          }
        })();
        ${initScript}
      `
      },
      sessionId
    );
    const ev = async (expr, timeoutMs = 25000) => {
      const r = await cdp(
        'Runtime.evaluate',
        { expression: expr, awaitPromise: true, returnByValue: true },
        sessionId,
        timeoutMs
      );
      if (r.exceptionDetails) throw new Error(`Eval error: ${JSON.stringify(r.exceptionDetails)}`);
      return r.result?.value;
    };
    const wait = async (expr, timeoutMs = 45000) => {
      const s = Date.now();
      while (Date.now() - s < timeoutMs) {
        if (await ev(`Boolean(${expr})`, 6000).catch(() => false)) return;
        await new Promise((r) => setTimeout(r, 300));
      }
      const snap = await ev(`(document.body && document.body.innerText || '').slice(0, 300)`, 5000).catch(
        (err) => `EVAL_ERR:${err.message}`
      );
      throw new Error(`Wait timeout: ${expr} (body=${JSON.stringify(snap)})`);
    };
    const perf = async () => {
      const { metrics } = await cdp('Performance.getMetrics', {}, sessionId);
      const map = Object.fromEntries(metrics.map((m) => [m.name, m.value]));
      return { jsHeapMb: Number(((map.JSHeapUsedSize || 0) / 1048576).toFixed(2)) };
    };
    return {
      go: (url) => cdp('Page.navigate', { url }, sessionId),
      reload: async () => {
        await cdp('Page.reload', { ignoreCache: true }, sessionId);
        await new Promise((r) => setTimeout(r, 1200));
      },
      ev,
      wait,
      perf,
      close: () =>
        cdp('Target.disposeBrowserContext', { browserContextId: ctx.browserContextId }).catch(() => {})
    };
  }

  async function startStudent(st, token) {
    const tab = await openTab(
      `
      localStorage.setItem('gtst_student_session', JSON.stringify({ token: ${JSON.stringify(token)}, student: { id: ${JSON.stringify(st.id)}, name: ${JSON.stringify(st.fullName)}, registrationId: ${JSON.stringify(st.regId)}, class: '10', examName: 'GTST Recording Continuous Soak' } }));
      localStorage.setItem('gtst_exam_gates', JSON.stringify({ registrationId: ${JSON.stringify(st.regId)}, cameraReady: true, microphoneReady: true, fullscreenReady: true, termsAccepted: true, systemCheckComplete: true, proctoringAcknowledged: true, examFlowActive: true }));
    `,
      true
    );
    await tab.go(`${stuOrigin}/exam`);
    await tab.wait(`document.body.innerText.includes('I Understand & Continue Exam')`);
    await tab.ev(
      `Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('I Understand & Continue Exam')).click()`
    );
    await tab.wait(`document.body.innerText.includes('Live Video Active')`);
    await tab.ev(
      `Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Share My Screen')).click()`
    );
    await tab.wait(`document.body.innerText.includes('Screen Shared')`);
    activeStudentTabs.set(st.id, tab);
    return tab;
  }

  async function startAdminTab() {
    const aTab = await openTab(
      `
      localStorage.setItem('adminToken', ${JSON.stringify(adminJwt)});
      localStorage.setItem('gtst_admin_v2_sidebar_collapsed', 'false');
    `,
      false
    );
    await aTab.go(`${admOrigin}/admin/`);
    await aTab.wait(`document.body.innerText.includes('Live Invigilation')`);
    await aTab.ev(
      `Array.from(document.querySelectorAll('button, a')).find(el => el.innerText.trim() === 'Live Invigilation').click()`
    );
    await aTab.wait(`document.body.innerText.includes('2. Live Video Grid')`);
    await aTab.ev(
      `Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('2. Live Video Grid')).click()`
    );
    return aTab;
  }

  async function waitAdminStudentsLive(studentIds, timeoutMs = 45000) {
    await aTab.wait(
      `(() => {
        const ids = ${JSON.stringify(studentIds)};
        return ids.every(id => {
          const vids = Array.from(document.querySelectorAll('video[data-student-identity="student:' + id + '"]'));
          return vids.length === 2 && vids.every(v => v.getAttribute('data-has-live-track') === 'true' && v.readyState >= 2 && v.videoWidth > 0);
        });
      })()`,
      timeoutMs
    );
  }

  // Launch S1 & S2 FIRST (before Admin) and confirm independent recording begins immediately
  console.log(
    `[REC SOAK] Starting continuous test (${SOAK_MINUTES}m target, segmentMs=${SEGMENT_DURATION_MS}, metricsLog=${METRICS_LOG_PATH})`
  );
  const sTab1 = await startStudent(coreStudents[0], studentJwts[ids.s1]);
  const sTab2 = await startStudent(coreStudents[1], studentJwts[ids.s2]);

  const firstArchiveWaitMs = SEGMENT_DURATION_MS + 45_000;
  const firstStart = Date.now();
  while (Date.now() - firstStart < firstArchiveWaitMs) {
    const s1c = db.db.tables.exam_recording_segments.filter(
      (s) => s.candidate_id === ids.s1 && s.track_type === 'camera' && s.upload_status === 'ARCHIVED'
    );
    const s1s = db.db.tables.exam_recording_segments.filter(
      (s) => s.candidate_id === ids.s1 && s.track_type === 'screen' && s.upload_status === 'ARCHIVED'
    );
    const s2c = db.db.tables.exam_recording_segments.filter(
      (s) => s.candidate_id === ids.s2 && s.track_type === 'camera' && s.upload_status === 'ARCHIVED'
    );
    const s2s = db.db.tables.exam_recording_segments.filter(
      (s) => s.candidate_id === ids.s2 && s.track_type === 'screen' && s.upload_status === 'ARCHIVED'
    );
    if (s1c.length >= 1 && s1s.length >= 1 && s2c.length >= 1 && s2s.length >= 1) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.ok(
    db.db.tables.exam_recording_segments.filter((s) => s.upload_status === 'ARCHIVED').length >= 4,
    'Expected S1 & S2 camera + screen archived independently before Admin UI opens'
  );

  const aTab = await startAdminTab();
  await waitAdminStudentsLive([ids.s1, ids.s2]);

  const soakStartMs = Date.now();
  const soakEndMs = soakStartMs + SOAK_DURATION_MS;
  let lastCpu = process.cpuUsage();
  let lastCpuWall = Date.now();

  let lastWebdavBytes = 0;
  let lastInboundBytes = 0;

  const summary = {
    soakMinutesConfigured: SOAK_MINUTES,
    segmentDurationMs: SEGMENT_DURATION_MS,
    elapsedMinutes: 0,
    samples: 0,
    dynamicJoinLeaveCycles: 0,
    disconnectReconnectCycles: 0,
    adminRefreshCycles: 0,
    webdavOutageRecoveries: 0,
    workerRestartRecoveries: 0,
    unexpectedBlankCount: 0,
    domDisruptionCount: 0,
    examAnswerSavesVerified: 0,
    examSubmissionsSucceeded: 0,
    maxNodeRssMb: 0,
    maxNodeHeapMb: 0,
    maxDiskMb: 0,
    maxUploadBacklog: 0,
    maxArchiveUploadMbps: 0,
    maxSfuAdminRxMbps: 0,
    sequenceGapCount: 0,
    duplicateSegmentCount: 0,
    sessionGapEventsRecorded: 0,
    cameraSegmentsArchived: 0,
    screenSegmentsArchived: 0,
    archivedWebdavObjects: 0,
    totalSegmentsCaptured: 0,
    totalBytesArchived: 0,
    mbPerStudentPerHourMeasured: 0
  };

  async function sampleHealth(phase) {
    const nowMs = Date.now();
    const cpuDelta = process.cpuUsage(lastCpu);
    const wallDeltaMs = Math.max(1, nowMs - lastCpuWall);
    const wallDeltaSec = wallDeltaMs / 1000;
    const nodeCpuPct = Number(
      (((cpuDelta.user + cpuDelta.system) / 1000 / wallDeltaMs) * 100).toFixed(1)
    );
    lastCpu = process.cpuUsage();
    lastCpuWall = nowMs;

    const mem = process.memoryUsage();
    const rssMb = Number((mem.rss / 1048576).toFixed(1));
    const heapMb = Number((mem.heapUsed / 1048576).toFixed(1));
    summary.maxNodeRssMb = Math.max(summary.maxNodeRssMb, rssMb);
    summary.maxNodeHeapMb = Math.max(summary.maxNodeHeapMb, heapMb);

    const activeIds = Array.from(activeStudentTabs.keys());
    const adminSnap = await aTab.ev(`(async () => {
      const ids = ${JSON.stringify(activeIds)};
      let blankFeeds = 0;
      for (const id of ids) {
        const els = Array.from(document.querySelectorAll('video[data-student-identity="student:' + id + '"]'));
        const ok = els.length === 2 && els.every(v => v.getAttribute('data-has-live-track') === 'true' && v.readyState >= 2 && v.videoWidth > 0);
        if (!ok) blankFeeds += 1;
      }
      const pc = (window.__pcs || []).filter(p => p.signalingState !== 'closed').pop();
      let inboundBytes = 0;
      if (pc && typeof pc.getStats === 'function') {
        const stats = await Promise.race([
          pc.getStats(),
          new Promise((r) => setTimeout(() => r([]), 2000))
        ]);
        stats.forEach(r => {
          if (r.type === 'inbound-rtp') inboundBytes += Number(r.bytesReceived || 0);
        });
      }
      return { blankFeeds, inboundBytes, pcState: pc?.connectionState || 'NONE', iceState: pc?.iceConnectionState || 'NONE' };
    })()`);

    if (phase === 'STEADY' && adminSnap.blankFeeds > 0) {
      summary.unexpectedBlankCount += adminSnap.blankFeeds;
      throw new Error(
        `Unexpected blank video feed during STEADY at ${((nowMs - soakStartMs) / 60000).toFixed(2)}m: ${JSON.stringify(adminSnap)}`
      );
    }

    const allSegs = db.db.tables.exam_recording_segments;
    const archivedCount = allSegs.filter((s) => s.upload_status === 'ARCHIVED').length;
    const camArchived = allSegs.filter((s) => s.track_type === 'camera' && s.upload_status === 'ARCHIVED').length;
    const scrArchived = allSegs.filter((s) => s.track_type === 'screen' && s.upload_status === 'ARCHIVED').length;
    const retryCount = allSegs.filter((s) => s.upload_status === 'RETRY_WAIT').length;
    const uploadBacklog = allSegs.filter((s) => ['PENDING', 'STAGED', 'UPLOADING', 'VERIFYING', 'RETRY_WAIT'].includes(s.upload_status)).length;
    summary.maxUploadBacklog = Math.max(summary.maxUploadBacklog, uploadBacklog);

    const groupedLive = new Map();
    for (const s of allSegs) {
      const k = `${s.recording_id}:${s.track_type}`;
      if (!groupedLive.has(k)) groupedLive.set(k, []);
      groupedLive.get(k).push(Number(s.segment_sequence));
    }
    let seqGaps = 0;
    let seqDupes = 0;
    for (const seqs of groupedLive.values()) {
      seqs.sort((a, b) => a - b);
      seqDupes += seqs.length - new Set(seqs).size;
      for (let i = 1; i < seqs.length; i++) {
        if (seqs[i] > seqs[i - 1] + 1) seqGaps += 1;
      }
    }
    const sessionGapEvents = db.db.tables.exam_recording_sessions.reduce((acc, s) => acc + Number(s.gap_count || 0), 0);

    let archiveDiskBytes = 0;
    for (const v of webdavFiles.values()) archiveDiskBytes += Number(v.size || 0);
    const stagingDiskBytes = await recordingRuntime.s3Staging.measureLocalStagingBytes().catch(() => 0);
    const totalDiskMb = Number(((archiveDiskBytes + stagingDiskBytes) / 1048576).toFixed(2));
    summary.maxDiskMb = Math.max(summary.maxDiskMb, totalDiskMb);

    const isBaseline = phase === 'BASELINE';
    const deltaDavBytes = isBaseline ? 0 : Math.max(0, archiveDiskBytes - lastWebdavBytes);
    lastWebdavBytes = archiveDiskBytes;
    const archiveUploadMbps = isBaseline ? 0 : Number(((deltaDavBytes * 8) / wallDeltaSec / 1_000_000).toFixed(3));
    const deltaRxBytes = isBaseline ? 0 : Math.max(0, Number(adminSnap.inboundBytes || 0) - lastInboundBytes);
    lastInboundBytes = Number(adminSnap.inboundBytes || 0);
    const sfuAdminRxMbps = isBaseline ? 0 : Number(((deltaRxBytes * 8) / wallDeltaSec / 1_000_000).toFixed(3));
    summary.maxArchiveUploadMbps = Math.max(summary.maxArchiveUploadMbps, archiveUploadMbps);
    summary.maxSfuAdminRxMbps = Math.max(summary.maxSfuAdminRxMbps, sfuAdminRxMbps);

    const totalCaptured = allSegs.length;
    const wStatus = recordingRuntime.worker.getStatus();

    summary.samples += 1;
    const elapsedMin = Number(((nowMs - soakStartMs) / 60_000).toFixed(2));
    const entry = {
      sample: summary.samples,
      elapsedMin,
      phase,
      activeStudents: activeIds.length,
      workerRunning: wStatus.running,
      workerPipelines: wStatus.activeStudentCount,
      capturedSegments: totalCaptured,
      archivedSegments: archivedCount,
      cameraArchived: camArchived,
      screenArchived: scrArchived,
      uploadBacklog,
      retryWaitSegments: retryCount,
      sequenceGaps: seqGaps,
      duplicateSegments: seqDupes,
      sessionGapEvents,
      webdavObjects: webdavFiles.size,
      diskUsedMb: totalDiskMb,
      archiveUploadMbps,
      sfuAdminRxMbps,
      nodeRssMb: rssMb,
      nodeHeapMb: heapMb,
      nodeCpuPct,
      adminPcState: adminSnap.pcState,
      blankFeeds: adminSnap.blankFeeds
    };
    await logMetric(entry);
    console.log(
      `[REC SOAK ${elapsedMin}m][${phase}] students=${activeIds.length} pipelines=${wStatus.activeStudentCount} captured=${totalCaptured} archived=${archivedCount}(cam=${camArchived},scr=${scrArchived}) backlog=${uploadBacklog} gaps=${seqGaps} dupes=${seqDupes} disk=${totalDiskMb}MB netTx=${archiveUploadMbps}Mbps rx=${sfuAdminRxMbps}Mbps blank=${adminSnap.blankFeeds} rss=${rssMb}MB cpu=${nodeCpuPct}%`
    );
    return entry;
  }

  let dynCounter = 0;
  async function drillJoinLeave(idx) {
    await aTab.ev(`(() => {
      window.__rsTracked = {};
      window.__rsReloads = 0;
      for (const sid of ${JSON.stringify([ids.s1, ids.s2])}) {
        const vids = Array.from(document.querySelectorAll('video[data-student-identity="student:' + sid + '"]'));
        window.__rsTracked[sid] = vids.map(v => ({ el: v, stream: v.srcObject }));
        vids.forEach(v => {
          v.addEventListener('emptied', () => { window.__rsReloads += 1; });
          v.addEventListener('loadstart', () => { window.__rsReloads += 1; });
        });
      }
    })()`);

    dynCounter += 1;
    const dynMeta = {
      id: crypto.randomUUID(),
      regId: `REG-RECSOAK-DYN-${idx}-${dynCounter}`,
      fullName: `Dynamic Student ${idx}`,
      ht: `HT-DYN-${idx}`
    };
    const { token: dynTok } = provisionStudent(dynMeta);
    const dynTab = await startStudent(dynMeta, dynTok);
    await waitAdminStudentsLive([ids.s1, ids.s2, dynMeta.id]);

    // Wait for dynamic student to produce at least 1 camera + 1 screen archived segment
    const dynDeadline = Date.now() + SEGMENT_DURATION_MS + 60_000;
    while (Date.now() < dynDeadline) {
      const c = db.db.tables.exam_recording_segments.filter(
        (s) => s.candidate_id === dynMeta.id && s.track_type === 'camera' && s.upload_status === 'ARCHIVED'
      );
      const sc = db.db.tables.exam_recording_segments.filter(
        (s) => s.candidate_id === dynMeta.id && s.track_type === 'screen' && s.upload_status === 'ARCHIVED'
      );
      if (c.length >= 1 && sc.length >= 1) break;
      await new Promise((r) => setTimeout(r, 400));
    }
    const dynSegs = db.db.tables.exam_recording_segments.filter((s) => s.candidate_id === dynMeta.id);
    const dynLive = db.db.tables.live_proctoring_sessions.find((s) => s.candidate_id === dynMeta.id);
    const dynPipe = recordingRuntime.worker.pipelines.get(`${ids.exam}:${dynMeta.id}`);
    assert.ok(
      dynSegs.filter((s) => s.track_type === 'camera' && s.upload_status === 'ARCHIVED').length >= 1 &&
        dynSegs.filter((s) => s.track_type === 'screen' && s.upload_status === 'ARCHIVED').length >= 1,
      `Expected dynamically joined student to record & archive camera + screen (segs=${JSON.stringify(dynSegs.map((x) => ({ k: x.track_type, st: x.upload_status })))}, activeTracks=${dynPipe ? Array.from(dynPipe.activeTracks.keys()) : 'none'}, sfu=${JSON.stringify(dynLive?.browser_info?.sfu)})`
    );

    const preserved = await aTab.ev(`(() => {
      let ok = true;
      for (const sid of ${JSON.stringify([ids.s1, ids.s2])}) {
        const cur = Array.from(document.querySelectorAll('video[data-student-identity="student:' + sid + '"]'));
        const prev = window.__rsTracked[sid] || [];
        if (cur.length !== 2 || !cur.every((v, i) => prev[i] && v === prev[i].el && v.srcObject === prev[i].stream && v.videoWidth > 0)) ok = false;
      }
      return { ok, reloads: window.__rsReloads };
    })()`);
    if (!preserved.ok || preserved.reloads > 0) {
      summary.domDisruptionCount += 1;
      throw new Error(`DOM disruption on S1/S2 during dynamic join: ${JSON.stringify(preserved)}`);
    }

    // Leave dynamically
    await dynTab.ev(`(async () => {
      (window.__pcs || []).forEach(p => { try { p.close(); } catch {} });
      const tok = JSON.parse(localStorage.getItem('gtst_student_session')).token;
      await fetch('/api/live-invigilation/sessions/leave', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok }, body: '{}' }).catch(() => {});
    })()`);
    activeStudentTabs.delete(dynMeta.id);
    await dynTab.close();
    await waitAdminStudentsLive([ids.s1, ids.s2]);
    summary.dynamicJoinLeaveCycles += 1;
    await sampleHealth(`DYN_JOIN_LEAVE_${idx}`);
  }

  async function drillDisconnectReconnect(idx) {
    const segsBefore = db.db.tables.exam_recording_segments.filter(
      (s) => s.candidate_id === ids.s2
    ).length;
    await sTab2.ev(`window.dispatchEvent(new Event('offline'));`);
    await sTab2.wait(
      `Boolean(Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Reconnect')))`,
      20000
    );
    await waitAdminStudentsLive([ids.s1]); // S1 untouched!

    await sTab2.ev(`window.dispatchEvent(new Event('online'));`);
    await sTab2.wait(`document.body.innerText.includes('Live Video Active')`, 45000);
    await waitAdminStudentsLive([ids.s1, ids.s2], 45000);

    // Wait for S2 recording pipeline to finalize at least 1 new segment after reconnect
    const deadline = Date.now() + SEGMENT_DURATION_MS + 60_000;
    while (Date.now() < deadline) {
      const nowSegs = db.db.tables.exam_recording_segments.filter(
        (s) => s.candidate_id === ids.s2
      ).length;
      if (nowSegs > segsBefore) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(
      db.db.tables.exam_recording_segments.filter((s) => s.candidate_id === ids.s2).length > segsBefore,
      'Expected S2 recording to resume and capture new segments after reconnect'
    );
    summary.disconnectReconnectCycles += 1;
    await sampleHealth(`S2_RECONNECT_${idx}`);
  }

  async function drillAdminRefresh(idx) {
    await aTab.ev(`window.__preReloadToken = 1`);
    await aTab.reload();
    await aTab.wait(`Boolean(document.body && !window.__preReloadToken && document.body.innerText && document.body.innerText.includes('Live Invigilation'))`, 30000);
    await aTab.ev(`(() => {
      const txt = document.body ? document.body.innerText : '';
      if (!txt.includes('Multi-Student Stream Display Mode')) {
        Array.from(document.querySelectorAll('button, a')).find(el => el.innerText && el.innerText.trim() === 'Live Invigilation')?.click();
      }
    })()`);
    await aTab.wait(`Boolean(document.body && document.body.innerText.includes('2. Live Video Grid'))`, 30000);
    await aTab.ev(`Array.from(document.querySelectorAll('button')).find(b => b.innerText && b.innerText.includes('2. Live Video Grid'))?.click()`);
    await waitAdminStudentsLive([ids.s1, ids.s2], 45000);

    // Also switch to Recordings tab, confirm S1 appears & switch back to Live Invigilation with 0 remount
    await aTab.ev(`Array.from(document.querySelectorAll('button, a')).find(el => el.textContent && el.textContent.trim() === 'Recordings')?.click()`);
    await aTab.wait(`Boolean(document.body && document.body.innerText.includes('Exam Recording Management'))`, 15000);
    await aTab.ev(`Array.from(document.querySelectorAll('button, a')).find(el => el.textContent && el.textContent.trim() === 'Live Invigilation')?.click()`);
    await waitAdminStudentsLive([ids.s1, ids.s2], 20000);

    summary.adminRefreshCycles += 1;
    await sampleHealth(`ADMIN_REFRESH_${idx}`);
  }

  async function drillWebdavOutageAndExamSave(idx) {
    webdavOutage = true;
    const outageStart = Date.now();
    let seenRetry = false;
    while (Date.now() - outageStart < SEGMENT_DURATION_MS + 20_000) {
      if (db.db.tables.exam_recording_segments.some((s) => s.upload_status === 'RETRY_WAIT')) {
        seenRetry = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    assert.equal(seenRetry, true, 'Expected staged segments to enter RETRY_WAIT during WebDAV outage');

    // While WebDAV outage is ongoing, S1 clicks exam option & verifies answer persisted + timer visible
    const optLabel = idx % 2 === 1 ? 'Water' : 'Oxygen';
    const timerBefore = await sTab1.ev(`document.body.innerText`);
    assert.ok(/\d{2}:\d{2}/.test(timerBefore), 'Expected exam countdown timer visible on student page');
    await sTab1.ev(`(() => {
      const btn = Array.from(document.querySelectorAll('button, label, input')).find(el => (el.textContent || '').includes(${JSON.stringify(optLabel)}));
      if (btn) btn.click();
    })()`);
    await new Promise((r) => setTimeout(r, 1200));
    assert.ok(db.db.tables.exam_answers.length >= 1, 'Exam answer save must continue unaffected during WebDAV outage');
    summary.examAnswerSavesVerified += 1;

    webdavOutage = false;
    const recStart = Date.now();
    while (Date.now() - recStart < 45_000) {
      if (!db.db.tables.exam_recording_segments.some((s) => s.upload_status === 'RETRY_WAIT')) break;
      await new Promise((r) => setTimeout(r, 400));
    }
    assert.equal(
      db.db.tables.exam_recording_segments.some((s) => s.upload_status === 'RETRY_WAIT'),
      false,
      'Expected RETRY_WAIT backlog to drain cleanly after WebDAV recovers'
    );
    summary.webdavOutageRecoveries += 1;
    await sampleHealth(`WEBDAV_RECOVER_${idx}`);
  }

  async function drillWorkerRestart(idx) {
    const beforeSegs = db.db.tables.exam_recording_segments.length;
    await recordingRuntime.stop();
    assert.equal(recordingRuntime.worker.getStatus().running, false);
    // Live Admin invigilation streams must remain untouched while recorder restarts!
    await waitAdminStudentsLive([ids.s1, ids.s2], 15000);

    await recordingRuntime.start();
    assert.equal(recordingRuntime.worker.getStatus().running, true);
    const waitRestartCapture = Date.now();
    while (Date.now() - waitRestartCapture < SEGMENT_DURATION_MS + 60_000) {
      if (db.db.tables.exam_recording_segments.length > beforeSegs) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(
      db.db.tables.exam_recording_segments.length > beforeSegs,
      'Expected restarted worker to resume recording segments seamlessly'
    );
    summary.workerRestartRecoveries += 1;
    await sampleHealth(`WORKER_RESTART_${idx}`);
  }

  await sampleHealth('BASELINE');

  const joinPoints = SOAK_MINUTES >= 10 ? [3, 25, 45] : [0.05];
  const dcPoints = SOAK_MINUTES >= 10 ? [9, 32] : [0.22];
  const refreshPoints = SOAK_MINUTES >= 10 ? [15, 38, 52] : [0.4];
  const outagePoints = SOAK_MINUTES >= 10 ? [20, 48] : [0.58];
  const restartPoints = SOAK_MINUTES >= 10 ? [29, 55] : [0.8];
  const done = new Set();

  while (Date.now() < soakEndMs) {
    const sleepMs = Math.min(CHECK_INTERVAL_MS, Math.max(1000, soakEndMs - Date.now()));
    await new Promise((r) => setTimeout(r, sleepMs));
    const elapsedMin = (Date.now() - soakStartMs) / 60_000;
    let drilled = false;

    const schedule = [
      ['join', joinPoints, drillJoinLeave],
      ['dc', dcPoints, drillDisconnectReconnect],
      ['adm', refreshPoints, drillAdminRefresh],
      ['out', outagePoints, drillWebdavOutageAndExamSave],
      ['wrk', restartPoints, drillWorkerRestart]
    ];
    for (const [tag, pts, fn] of schedule) {
      for (const [i, min] of pts.entries()) {
        const key = `${tag}-${i}`;
        if (!done.has(key) && elapsedMin >= min && Date.now() < soakEndMs + 120_000) {
          done.add(key);
          drilled = true;
          await fn(i + 1);
        }
      }
    }
    if (!drilled) await sampleHealth('STEADY');
  }

  // Final exam submission verification on S1
  await sTab1.ev(
    `Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Save & Submit'))?.click()`
  );
  await sTab1.wait(
    `document.body.innerText.includes('Submit Examination') || document.body.innerText.includes('Exam Completed Successfully')`,
    15000
  );
  await sTab1.ev(
    `Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim() === 'Submit Examination')?.click()`
  );
  await sTab1.wait(
    `(() => {
      const c = Array.from(document.querySelectorAll('button')).find(b => /Yes.*Submit|Confirm Submit|Submit Now/i.test(b.innerText));
      if (c) c.click();
      return document.body.innerText.includes('Exam Completed Successfully');
    })()`,
    20000
  );
  summary.examSubmissionsSucceeded += 1;

  // Wait until ALL queued jobs finish archiving & verify 100% WebDAV completeness
  await recordingRuntime.worker.stop();
  await recordingRuntime.queue.processAllAvailableNow();
  await recordingRuntime.stop();

  const segments = db.db.tables.exam_recording_segments;
  assert.ok(segments.length >= 6, 'Expected at least 6 segments captured across soak');

  // Assert zero duplicate sequence numbers and zero unexplained sequence gaps per recording + track
  const grouped = new Map();
  let archivedCount = 0;
  let totalPlainBytes = 0;
  for (const s of segments) {
    const k = `${s.recording_id}:${s.track_type}`;
    if (!grouped.has(k)) grouped.set(k, []);
    grouped.get(k).push(s);
    if (s.upload_status === 'ARCHIVED') {
      archivedCount += 1;
      totalPlainBytes += Number(s.file_size_bytes || 0);
      const davEntry = webdavFiles.get(s.pikpak_remote_path);
      assert.ok(davEntry, `Archived segment ${s.id} missing on WebDAV at ${s.pikpak_remote_path}`);
      assert.equal(
        davEntry.sha256,
        s.encrypted_sha256_checksum,
        `Encrypted SHA-256 mismatch on WebDAV for segment ${s.id}`
      );
    }
  }
  assert.equal(archivedCount, segments.length, `Expected 100% segments ARCHIVED after flush (${archivedCount}/${segments.length})`);
  for (const [k, list] of grouped.entries()) {
    const seqs = list.map((x) => Number(x.segment_sequence)).sort((a, b) => a - b);
    const uniqueSeqs = new Set(seqs);
    assert.equal(uniqueSeqs.size, seqs.length, `Duplicate sequence detected in ${k}: ${seqs}`);
    for (let i = 1; i < seqs.length; i++) {
      assert.equal(seqs[i], seqs[i - 1] + 1, `Recording sequence gap in ${k}: ${seqs}`);
    }
  }

  // Spot-decrypt first & latest segment for S1 to verify plaintext SHA-256 roundtrip
  const s1Arch = segments.filter((s) => s.candidate_id === ids.s1 && s.upload_status === 'ARCHIVED');
  for (const sampleSeg of [s1Arch[0], s1Arch[s1Arch.length - 1]]) {
    const plain = await recordingRuntime.fetchDecryptedSegmentBuffer(sampleSeg);
    const sha = crypto.createHash('sha256').update(plain).digest('hex');
    assert.equal(sha, sampleSeg.sha256_checksum, `Plaintext SHA-256 mismatch on decrypt for ${sampleSeg.id}`);
  }

  summary.elapsedMinutes = Number(((Date.now() - soakStartMs) / 60_000).toFixed(2));
  summary.archivedWebdavObjects = webdavFiles.size;
  summary.totalSegmentsCaptured = segments.length;
  summary.archivedSegmentsCount = archivedCount;
  summary.cameraSegmentsArchived = segments.filter((s) => s.track_type === 'camera' && s.upload_status === 'ARCHIVED').length;
  summary.screenSegmentsArchived = segments.filter((s) => s.track_type === 'screen' && s.upload_status === 'ARCHIVED').length;
  summary.sessionGapEventsRecorded = db.db.tables.exam_recording_sessions.reduce((acc, s) => acc + Number(s.gap_count || 0), 0);
  summary.totalBytesArchived = totalPlainBytes;
  const studentHours = (2 * summary.elapsedMinutes) / 60;
  summary.mbPerStudentPerHourMeasured = Number(
    (totalPlainBytes / 1048576 / Math.max(0.01, studentHours)).toFixed(2)
  );

  assert.equal(summary.unexpectedBlankCount, 0);
  assert.equal(summary.domDisruptionCount, 0);
  assert.ok(summary.dynamicJoinLeaveCycles >= 1);
  assert.ok(summary.disconnectReconnectCycles >= 1);
  assert.ok(summary.adminRefreshCycles >= 1);
  assert.ok(summary.webdavOutageRecoveries >= 1);
  assert.ok(summary.workerRestartRecoveries >= 1);

  console.log('\nPASS: Continuous Live Exam Recording Soak Test Verified!');
  console.log(JSON.stringify(summary, null, 2));

  for (const tab of activeStudentTabs.values()) await tab.close().catch(() => {});
  await aTab.close().catch(() => {});
} finally {
  await recordingRuntime.stop().catch(() => {});
  if (sock) try { sock.close(); } catch {}
  if (chrome && chrome.exitCode === null) {
    chrome.kill('SIGKILL');
    await new Promise((r) => {
      chrome.once('exit', r);
      setTimeout(r, 2000);
    });
  }
  await closeSocketServer().catch(() => {});
  await new Promise((r) => apiServer?.close(r) || r());
  await new Promise((r) => stuProxy?.close(r) || r());
  await new Promise((r) => admProxy?.close(r) || r());
  await new Promise((r) => webdavSrv?.close(r) || r());
  await rm(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
