// 60+ Minute Continuous Cloudflare Realtime SFU Soak & Stability Suite
// Drives real Chromium headless tabs (multiple students + Admin dashboard)
// continuously against live Cloudflare Realtime SFU with lifecycle injections:
// - Continuous camera + screen sharing on multiple students
// - Dynamic student join/remove (asserting zero DOM/srcObject disruption on peers)
// - Admin browser reload & automatic SFU recovery
// - Student network disconnect/reconnect recovery
// - Search/filter toggle subscription preservation
// - Minute-by-minute memory, CPU, WebRTC RTCPeerConnection state, track state,
//   inbound/outbound RTP frame/byte progression, and /sfu/admin/subscribe counts.

import { createServer } from 'node:http';
import { readFile, appendFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import net from 'node:net';
import assert from 'node:assert/strict';

const rootDir = path.resolve(import.meta.dirname, '..');
const require = createRequire(path.join(rootDir, 'package.json'));
const studentDistDir = path.join(rootDir, 'dist');
const adminDistDir = path.join(rootDir, 'admin-frontend', 'dist');
const chromePath = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const SOAK_MINUTES = Math.max(1, Number(process.env.SOAK_MINUTES || 60.5));
const SOAK_DURATION_MS = Math.round(SOAK_MINUTES * 60_000);
const CHECK_INTERVAL_MS = Math.max(5000, Number(process.env.SOAK_CHECK_MS || (SOAK_MINUTES < 5 ? 10_000 : 60_000)));
const METRICS_LOG_PATH = process.env.SOAK_METRICS_LOG || path.join(os.tmpdir(), `gtst-cf-sfu-soak-${Date.now()}.jsonl`);

// Load Cloudflare Realtime credentials into memory (never printed or persisted)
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
  // Rely on environment variables in CI
}

if (!process.env.CLOUDFLARE_REALTIME_APP_ID || !process.env.CLOUDFLARE_REALTIME_API_TOKEN) {
  throw new Error('CLOUDFLARE_REALTIME_APP_ID and CLOUDFLARE_REALTIME_API_TOKEN are required');
}

process.env.STUDENT_JWT_SECRET = 'soak-student-jwt-secret-0123456789abcdef';
process.env.ADMIN_JWT_SECRET = 'soak-admin-jwt-secret-0123456789abcdef';
process.env.NODE_ENV = 'test';
process.env.ENABLE_DB_FAILOVER = 'false';
process.env.LIVE_INVIGILATION_ENABLED = 'true';
process.env.LIVE_INVIGILATION_ROOM_SHARD_SIZE = '50';

const jwt = require(path.join(rootDir, 'backend/node_modules/jsonwebtoken'));
const { createMemorySupabase } = require(path.join(rootDir, 'backend/test/helpers/memorySupabase.js'));
const { initSocketServer, closeSocketServer } = require(path.join(rootDir, 'backend/src/realtime/socketServer.js'));

const now = new Date().toISOString();
const ids = {
  exam: crypto.randomUUID(),
  cls: crypto.randomUUID(),
  subject: crypto.randomUUID(),
  q1: crypto.randomUUID(),
  admin: crypto.randomUUID(),
  s1: crypto.randomUUID(),
  s2: crypto.randomUUID(),
  s3: crypto.randomUUID(),
  s4: crypto.randomUUID()
};
const studentsMeta = [
  { id: ids.s1, regId: 'REG-SOAK-001', fullName: 'Aarav Soak', ht: 'HT-S-1' },
  { id: ids.s2, regId: 'REG-SOAK-002', fullName: 'Bhavna Soak', ht: 'HT-S-2' },
  { id: ids.s3, regId: 'REG-SOAK-003', fullName: 'Chirag Soak', ht: 'HT-S-3' },
  { id: ids.s4, regId: 'REG-SOAK-004', fullName: 'Deepika Soak', ht: 'HT-S-4' }
];

// Keep exam deadline 3 hours in future so attempts stay IN_PROGRESS beyond 60m
const deadlineAt = new Date(Date.now() + 180 * 60_000).toISOString();
const tokenExpiryIso = new Date(Date.now() + 240 * 60_000).toISOString();

const seed = {
  exams: [{ id: ids.exam, exam_code: 'SOAK26', exam_name: 'Cloudflare SFU 60m Soak', status: 'ACTIVE', seconds_per_question: 7200, duration_minutes: 180, created_at: now }],
  classes: [{ id: ids.cls, exam_id: ids.exam, class_name: 'Class 10', created_at: now }],
  subjects: [{ id: ids.subject, class_id: ids.cls, subject_name: 'Science', display_order: 1 }],
  questions: [{ id: ids.q1, subject_id: ids.subject, question_text: 'Q1?', option_a: 'A', option_b: 'B', option_c: 'C', option_d: 'D', correct_option: 'A', marks: 1, created_at: now }],
  admin_users: [{ id: ids.admin, name: 'Soak Admin', email: 'soakadmin@test.com', password_hash: 'x', role: 'admin', is_active: true }],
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
for (const st of studentsMeta) {
  const sid = crypto.randomUUID();
  const lid = crypto.randomUUID();
  seed.exam_candidates.push({ id: st.id, registration_id: st.regId, full_name: st.fullName, student_class: '10', hall_ticket_number: st.ht, created_at: now });
  seed.exam_sessions.push({
    id: sid,
    candidate_id: st.id,
    exam_id: ids.exam,
    class_id: ids.cls,
    status: 'IN_PROGRESS',
    started_at: now,
    question_started_at: now,
    deadline_at: deadlineAt,
    seconds_per_question: 7200,
    last_activity_at: now,
    sequence_initialized_at: now,
    current_position: 0,
    current_subject_index: 0,
    current_question_index: 0,
    total_questions: 1,
    max_score: 1,
    proctoring_warning_count: 0
  });
  seed.exam_attempt_questions.push({
    id: crypto.randomUUID(),
    session_id: sid,
    question_id: ids.q1,
    subject_id: ids.subject,
    subject_index: 0,
    question_index: 0,
    subject_key: 'science',
    subject_name: 'Science',
    question_number: 1,
    question_text: 'Q1?',
    option_a: 'A',
    option_b: 'B',
    option_c: 'C',
    option_d: 'D',
    correct_option: 'A',
    position: 0,
    marks: 1
  });
  seed.student_login_sessions.push({
    candidate_id: st.id,
    login_session_id: lid,
    created_at: now,
    last_seen_at: now,
    expires_at: tokenExpiryIso,
    token_expires_at: tokenExpiryIso
  });
  seed.exam_preflight.push({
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
  seed.student_presence.push({ candidate_id: st.id, stage: 'IN_EXAM', updated_at: now });
  registrations.push({ id: crypto.randomUUID(), registration_id: st.regId, student_class: '10', payment_status: 'SUCCESS' });
  studentJwts.push(jwt.sign({ candidateId: st.id, registrationId: st.regId, studentClass: '10', typ: 'student', loginSessionId: lid }, process.env.STUDENT_JWT_SECRET, { algorithm: 'HS256', expiresIn: '4h' }));
}
const adminJwt = jwt.sign({ adminId: ids.admin, role: 'admin', typ: 'admin' }, process.env.ADMIN_JWT_SECRET, { algorithm: 'HS256', expiresIn: '8h' });

const db = createMemorySupabase(seed);
const registrationDb = createMemorySupabase({ registrations });
for (const [file, client] of [['examSupabase.js', db], ['registrationSupabase.js', registrationDb]]) {
  const filename = require.resolve(path.join(rootDir, `backend/src/config/${file}`));
  require.cache[filename] = { id: filename, filename, loaded: true, exports: client };
}

const app = require(path.join(rootDir, 'backend/src/server.js'));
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
        delete h.host;
        delete h.origin;
        delete h.referer;
        const up = await fetch(`${apiOrigin}${url.pathname}${url.search}`, {
          method: req.method,
          headers: h,
          ...(body.length > 0 && req.method !== 'GET' && req.method !== 'HEAD' ? { body } : {})
        });
        const buf = Buffer.from(await up.arrayBuffer());
        res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') || 'application/json' });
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
      const hdrs = Object.entries(req.headers)
        .filter(([k]) => k.toLowerCase() !== 'host')
        .map(([k, v]) => `${k}: ${v}`)
        .join('\r\n');
      up.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\nHost: 127.0.0.1:${apiPort}\r\n${hdrs}\r\n\r\n`);
      if (head?.length) up.write(head);
      sock.pipe(up).pipe(sock);
    });
    up.on('error', () => sock.destroy());
    sock.on('error', () => up.destroy());
  });
  return srv;
}

const sSrv = createProxy(studentDistDir);
const aSrv = createProxy(adminDistDir, '/admin');
await new Promise((r) => sSrv.listen(0, '127.0.0.1', r));
await new Promise((r) => aSrv.listen(0, '127.0.0.1', r));
const sOrig = `http://127.0.0.1:${sSrv.address().port}`;
const aOrig = `http://127.0.0.1:${aSrv.address().port}`;

await writeFile(METRICS_LOG_PATH, '');
const profileDir = await mkdtemp(path.join(os.tmpdir(), 'gtst-cf-soak-'));
let chrome;
let sock;

async function logMetric(entry) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
  await appendFile(METRICS_LOG_PATH, line + '\n');
}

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
      `--user-data-dir=${profileDir}`,
      'about:blank'
    ],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
  );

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
  await new Promise((res) => sock.addEventListener('open', res, { once: true }));
  let idSeq = 0;
  const pend = new Map();
  const cdp = (method, params = {}, sid) =>
    new Promise((res, rej) => {
      const id = ++idSeq;
      const t = setTimeout(() => {
        pend.delete(id);
        rej(new Error(`CDP timeout: ${method}`));
      }, 25000);
      pend.set(id, { res, rej, t });
      sock.send(JSON.stringify({ id, method, params, ...(sid ? { sessionId: sid } : {}) }));
    });
  sock.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id) {
      const p = pend.get(m.id);
      if (!p) return;
      clearTimeout(p.t);
      pend.delete(m.id);
      m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
    } else if (m.method === 'Target.targetCrashed') {
      console.error('TARGET_CRASHED:', JSON.stringify(m.params));
    }
  });

  async function openTab(orig, lsScript) {
    const ctx = await cdp('Target.createBrowserContext');
    const t = await cdp('Target.createTarget', { url: 'about:blank', browserContextId: ctx.browserContextId });
    const { sessionId } = await cdp('Target.attachToTarget', { targetId: t.targetId, flatten: true });
    await cdp('Page.enable', {}, sessionId);
    await cdp('Runtime.enable', {}, sessionId);
    await cdp('Performance.enable', {}, sessionId);
    await cdp('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        (() => {
          const origFetch = window.fetch.bind(window);
          window.__apiLog = [];
          window.fetch = async (input, init = {}) => {
            const u = new URL(typeof input === 'string' ? input : input.url, location.href);
            const target = u.pathname.startsWith('/api/') ? location.origin + u.pathname + u.search : input;
            const r = await origFetch(target, init);
            if (u.pathname.includes('/sfu/')) {
              let subMeta;
              if (u.pathname.endsWith('/subscribe') && typeof init.body === 'string') {
                try { subMeta = JSON.parse(init.body).subscriptions; } catch {}
              }
              window.__apiLog.push({ t: Math.round(performance.now()), p: u.pathname, st: r.status, ...(subMeta ? { subMeta } : {}) });
            }
            return r;
          };
          const OrigPC = window.RTCPeerConnection;
          window.__pcs = [];
          window.RTCPeerConnection = function(...args) {
            const pc = new OrigPC(...args);
            window.__pcs.push(pc);
            return pc;
          };
          window.RTCPeerConnection.prototype = OrigPC.prototype;
          if (navigator.mediaDevices) {
            navigator.mediaDevices.getDisplayMedia = async () => {
              const c = document.createElement('canvas'); c.width = 640; c.height = 360;
              const ctx2 = c.getContext('2d');
              let frame = 0;
              const draw = () => {
                ctx2.fillStyle = '#0f172a';
                ctx2.fillRect(0, 0, 640, 360);
                ctx2.fillStyle = '#38bdf8';
                ctx2.fillRect(40 + ((frame * 6) % 240), 100, 160, 80);
                ctx2.fillStyle = '#ffffff';
                ctx2.font = 'bold 20px sans-serif';
                ctx2.fillText('SOAK SCREEN #' + frame, 30, 50);
                frame += 1;
              };
              draw();
              const timer = setInterval(draw, 150);
              const stream = c.captureStream(10);
              const tr = stream.getVideoTracks()[0];
              const origStop = tr.stop.bind(tr);
              tr.stop = () => { clearInterval(timer); origStop(); };
              tr.addEventListener('ended', () => clearInterval(timer), { once: true });
              return stream;
            };
          }
        })();
        ${lsScript}
      `
    }, sessionId);

    const ev = async (expr) => {
      const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result?.value;
    };
    const wait = async (p, ms = 35000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        try {
          if (await ev(`Boolean(document.body) && (${p})`)) return true;
        } catch (err) {
          const msg = err?.message || '';
          if (!/navigated|context|destroyed/i.test(msg)) throw err;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error(`wait timeout: ${p}`);
    };
    const perf = async () => {
      const res = await cdp('Performance.getMetrics', {}, sessionId);
      const map = Object.fromEntries((res.metrics || []).map((m) => [m.name, m.value]));
      return {
        jsHeapMb: Number(((map.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2)),
        domNodes: map.Nodes || 0
      };
    };
    return {
      nav: (u) => cdp('Page.navigate', { url: orig + u }, sessionId),
      reload: () => cdp('Page.reload', {}, sessionId),
      close: async () => {
        await cdp('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
        await cdp('Target.disposeBrowserContext', { browserContextId: ctx.browserContextId }).catch(() => {});
      },
      ev,
      wait,
      perf
    };
  }

  async function startStudent(idx, customMeta = null, customJwt = null) {
    const st = customMeta || studentsMeta[idx];
    const tok = customJwt || studentJwts[idx];
    const tab = await openTab(
      sOrig,
      `localStorage.setItem('gtst_student_session', JSON.stringify({ token: ${JSON.stringify(tok)}, student: { id: ${JSON.stringify(st.id)}, name: ${JSON.stringify(st.fullName)}, registrationId: ${JSON.stringify(st.regId)}, class: '10', examName: 'Cloudflare SFU 60m Soak' } })); localStorage.setItem('gtst_exam_gates', JSON.stringify({ registrationId: ${JSON.stringify(st.regId)}, cameraReady: true, microphoneReady: true, fullscreenReady: true, termsAccepted: true, systemCheckComplete: true, proctoringAcknowledged: true, examFlowActive: true }));`
    );
    await tab.nav('/exam');
    await tab.wait(`document.body.innerText.includes('I Understand & Continue Exam')`);
    await tab.ev(`Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('I Understand & Continue Exam')).click()`);
    await tab.wait(`document.body.innerText.includes('Live Video Active')`);
    await tab.ev(`Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Share My Screen')).click()`);
    await tab.wait(`document.body.innerText.includes('Screen Shared')`);
    return tab;
  }

  function provisionDynamicStudent(cycleNum) {
    const dynId = crypto.randomUUID();
    const dynSid = crypto.randomUUID();
    const dynLid = crypto.randomUUID();
    const tNow = new Date().toISOString();
    const st = { id: dynId, regId: `REG-SOAK-D${cycleNum}`, fullName: `Dynamic Student ${cycleNum}`, ht: `HT-D-${cycleNum}` };
    db.db.tables.exam_candidates.push({ id: st.id, registration_id: st.regId, full_name: st.fullName, student_class: '10', hall_ticket_number: st.ht, created_at: tNow });
    db.db.tables.exam_sessions.push({
      id: dynSid,
      candidate_id: st.id,
      exam_id: ids.exam,
      class_id: ids.cls,
      status: 'IN_PROGRESS',
      started_at: tNow,
      question_started_at: tNow,
      deadline_at: deadlineAt,
      seconds_per_question: 7200,
      last_activity_at: tNow,
      sequence_initialized_at: tNow,
      current_position: 0,
      current_subject_index: 0,
      current_question_index: 0,
      total_questions: 1,
      max_score: 1,
      proctoring_warning_count: 0
    });
    db.db.tables.exam_attempt_questions.push({
      id: crypto.randomUUID(),
      session_id: dynSid,
      question_id: ids.q1,
      subject_id: ids.subject,
      subject_index: 0,
      question_index: 0,
      subject_key: 'science',
      subject_name: 'Science',
      question_number: 1,
      question_text: 'Q1?',
      option_a: 'A',
      option_b: 'B',
      option_c: 'C',
      option_d: 'D',
      correct_option: 'A',
      position: 0,
      marks: 1
    });
    db.db.tables.student_login_sessions.push({
      candidate_id: st.id,
      login_session_id: dynLid,
      created_at: tNow,
      last_seen_at: tNow,
      expires_at: tokenExpiryIso,
      token_expires_at: tokenExpiryIso
    });
    db.db.tables.exam_preflight.push({
      id: crypto.randomUUID(),
      candidate_id: st.id,
      exam_id: ids.exam,
      camera_check: true,
      microphone_check: true,
      fullscreen_check: false,
      system_check_completed_at: tNow,
      rules_accepted_at: tNow,
      created_at: tNow,
      updated_at: tNow
    });
    db.db.tables.student_presence.push({ candidate_id: st.id, stage: 'IN_EXAM', updated_at: tNow });
    registrationDb.db.tables.registrations.push({ id: crypto.randomUUID(), registration_id: st.regId, student_class: '10', payment_status: 'SUCCESS' });
    const dynJwt = jwt.sign({ candidateId: st.id, registrationId: st.regId, studentClass: '10', typ: 'student', loginSessionId: dynLid }, process.env.STUDENT_JWT_SECRET, { algorithm: 'HS256', expiresIn: '4h' });
    return { meta: st, jwt: dynJwt };
  }

  console.log(`[SOAK START] Target duration: ${SOAK_MINUTES}m (check every ${Math.round(CHECK_INTERVAL_MS / 1000)}s). Metrics log: ${METRICS_LOG_PATH}`);
  const sTab1 = await startStudent(0);
  const sTab2 = await startStudent(1);
  const sTab3 = await startStudent(2);
  let sTab4 = null;

  const aTab = await openTab(aOrig, `localStorage.setItem('adminToken', ${JSON.stringify(adminJwt)});`);
  await aTab.nav('/admin/');
  await aTab.wait(`document.body.innerText.includes('Live Invigilation')`);
  await aTab.ev(`Array.from(document.querySelectorAll('button, a')).find(el => el.innerText.trim() === 'Live Invigilation').click()`);
  await aTab.wait(`document.body.innerText.includes('2. Live Video Grid')`);
  await aTab.ev(`Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('2. Live Video Grid')).click()`);

  const waitStudentsLive = async (studentIds, ms = 40000) => {
    const expr = `(() => {
      const ids = ${JSON.stringify(studentIds)};
      return ids.every(id => {
        const vids = Array.from(document.querySelectorAll('video[data-student-identity="student:' + id + '"]'));
        return vids.length === 2 && vids.every(v => v.getAttribute('data-has-live-track') === 'true' && v.readyState >= 2 && v.videoWidth > 0);
      });
    })()`;
    await aTab.wait(expr, ms);
  };

  await waitStudentsLive([ids.s1, ids.s2, ids.s3]);
  const activeStudentTabs = new Map([
    [ids.s1, sTab1],
    [ids.s2, sTab2],
    [ids.s3, sTab3]
  ]);

  const soakStartMs = Date.now();
  const soakEndMs = soakStartMs + SOAK_DURATION_MS;
  let lastCpuUsage = process.cpuUsage();
  let lastCpuTimeMs = Date.now();

  const summary = {
    soakMinutesConfigured: SOAK_MINUTES,
    elapsedMinutes: 0,
    samples: 0,
    unexpectedBlankCount: 0,
    studentsAddedRemoved: 0,
    adminRefreshes: 0,
    studentDisconnectRecoveries: 0,
    filterChecks: 0,
    domDisruptionCount: 0,
    maxNodeRssMb: 0,
    maxNodeHeapMb: 0,
    maxAdminJsHeapMb: 0,
    maxStudentTotalJsHeapMb: 0,
    finalSubscribeCount: 0
  };

  async function sampleHealth(phase = 'STEADY') {
    const nowMs = Date.now();
    const cpuDelta = process.cpuUsage(lastCpuUsage);
    const wallDeltaMs = Math.max(1, nowMs - lastCpuTimeMs);
    lastCpuUsage = process.cpuUsage();
    lastCpuTimeMs = nowMs;
    const nodeCpuPct = Number((((cpuDelta.user + cpuDelta.system) / 1000 / wallDeltaMs) * 100).toFixed(1));

    const mem = process.memoryUsage();
    const rssMb = Number((mem.rss / (1024 * 1024)).toFixed(1));
    const heapMb = Number((mem.heapUsed / (1024 * 1024)).toFixed(1));
    summary.maxNodeRssMb = Math.max(summary.maxNodeRssMb, rssMb);
    summary.maxNodeHeapMb = Math.max(summary.maxNodeHeapMb, heapMb);

    const adminPerf = await aTab.perf();
    summary.maxAdminJsHeapMb = Math.max(summary.maxAdminJsHeapMb, adminPerf.jsHeapMb);

    const activeIds = Array.from(activeStudentTabs.keys());
    const adminSnapshot = await aTab.ev(`(async () => {
      const ids = ${JSON.stringify(activeIds)};
      const videos = {};
      let blankFeeds = 0;
      for (const id of ids) {
        const els = Array.from(document.querySelectorAll('video[data-student-identity="student:' + id + '"]'));
        const ok = els.length === 2 && els.every(v => v.getAttribute('data-has-live-track') === 'true' && v.readyState >= 2 && v.videoWidth > 0);
        if (!ok) blankFeeds += 1;
        videos[id.slice(0, 8)] = els.map(v => ({
          src: v.getAttribute('data-track-source'),
          live: v.getAttribute('data-has-live-track'),
          rs: v.readyState,
          w: v.videoWidth,
          h: v.videoHeight,
          t: Number(v.currentTime.toFixed(1))
        }));
      }
      const pc = (window.__pcs || []).filter(p => p.signalingState !== 'closed').pop();
      let inboundFrames = 0;
      let inboundBytes = 0;
      if (pc) {
        const stats = await pc.getStats();
        stats.forEach(r => {
          if (r.type === 'inbound-rtp' && r.kind === 'video') {
            inboundFrames += Number(r.framesDecoded || 0);
            inboundBytes += Number(r.bytesReceived || 0);
          }
        });
      }
      const sfuStatus = document.querySelector('[data-admin-sfu-status]')?.getAttribute('data-admin-sfu-status') || 'UNKNOWN';
      const subscribeCount = (window.__apiLog || []).filter(e => e.p.endsWith('/sfu/admin/subscribe')).length;
      return { blankFeeds, videos, pcState: pc?.connectionState || 'NONE', iceState: pc?.iceConnectionState || 'NONE', inboundFrames, inboundBytes, sfuStatus, subscribeCount };
    })()`);

    summary.finalSubscribeCount = adminSnapshot.subscribeCount;
    const stuStates = {};
    let studentTotalJsHeapMb = 0;
    for (const [sid, tab] of activeStudentTabs.entries()) {
      const sPerf = await tab.perf();
      studentTotalJsHeapMb += sPerf.jsHeapMb;
      stuStates[sid.slice(0, 8)] = await tab.ev(`(() => {
        const pc = (window.__pcs || []).filter(p => p.signalingState !== 'closed').pop();
        const txt = document.body ? document.body.innerText.slice(0, 120).replace(/\\s+/g, ' ') : '';
        return { pc: pc?.connectionState || 'NONE', ice: pc?.iceConnectionState || 'NONE', jsHeapMb: ${sPerf.jsHeapMb}, txt };
      })()`);
    }
    studentTotalJsHeapMb = Number(studentTotalJsHeapMb.toFixed(2));
    summary.maxStudentTotalJsHeapMb = Math.max(summary.maxStudentTotalJsHeapMb, studentTotalJsHeapMb);

    if (phase === 'STEADY' && adminSnapshot.blankFeeds > 0) {
      summary.unexpectedBlankCount += adminSnapshot.blankFeeds;
      throw new Error(`Unexpected blank/stalled feed detected during ${phase} at ${( (nowMs - soakStartMs) / 60000 ).toFixed(2)}m: ${JSON.stringify({ adminSnapshot, stuStates })}`);
    }

    summary.samples += 1;
    const elapsedMin = Number(((nowMs - soakStartMs) / 60_000).toFixed(2));
    const entry = {
      sample: summary.samples,
      elapsedMin,
      phase,
      activeStudents: activeIds.length,
      nodeRssMb: rssMb,
      nodeHeapMb: heapMb,
      nodeCpuPct,
      adminJsHeapMb: adminPerf.jsHeapMb,
      studentTotalJsHeapMb,
      adminDomNodes: adminPerf.domNodes,
      adminSfuStatus: adminSnapshot.sfuStatus,
      adminPcState: adminSnapshot.pcState,
      adminIceState: adminSnapshot.iceState,
      inboundFrames: adminSnapshot.inboundFrames,
      inboundBytes: adminSnapshot.inboundBytes,
      subscribeCount: adminSnapshot.subscribeCount,
      blankFeeds: adminSnapshot.blankFeeds,
      stuStates
    };
    await logMetric(entry);
    console.log(`[SOAK ${elapsedMin}m][${phase}] students=${activeIds.length} blank=${adminSnapshot.blankFeeds} subs=${adminSnapshot.subscribeCount} frames=${adminSnapshot.inboundFrames} nodeRss=${rssMb}MB heap=${heapMb}MB cpu=${nodeCpuPct}% admHeap=${adminPerf.jsHeapMb}MB stuHeap=${studentTotalJsHeapMb}MB`);
    return entry;
  }

  async function runAddRemoveCycle(cycleNum) {
    // Snapshot DOM + srcObject on S1, S2, S3
    await aTab.ev(`(() => {
      window.__soakTracked = {};
      window.__soakReloads = 0;
      window.__soakWatched = window.__soakWatched || new WeakSet();
      for (const sid of ${JSON.stringify([ids.s1, ids.s2, ids.s3])}) {
        const vids = Array.from(document.querySelectorAll('video[data-student-identity="student:' + sid + '"]'));
        window.__soakTracked[sid] = vids.map(v => ({ el: v, stream: v.srcObject }));
        vids.forEach(v => {
          if (window.__soakWatched.has(v)) return;
          window.__soakWatched.add(v);
          v.addEventListener('emptied', () => { window.__soakReloads += 1; });
          v.addEventListener('loadstart', () => { window.__soakReloads += 1; });
        });
      }
    })()`);

    const dyn = provisionDynamicStudent(cycleNum);
    sTab4 = await startStudent(-1, dyn.meta, dyn.jwt);
    activeStudentTabs.set(dyn.meta.id, sTab4);
    await waitStudentsLive([ids.s1, ids.s2, ids.s3, dyn.meta.id]);
    await sampleHealth('S4_JOINED');

    const preserved = await aTab.ev(`(() => {
      let ok = true;
      const details = {};
      for (const sid of ${JSON.stringify([ids.s1, ids.s2, ids.s3])}) {
        const cur = Array.from(document.querySelectorAll('video[data-student-identity="student:' + sid + '"]'));
        const prev = window.__soakTracked[sid] || [];
        const per = cur.map((v, i) => ({
          src: v.getAttribute('data-track-source'),
          elSame: Boolean(prev[i] && v === prev[i].el),
          streamSame: Boolean(prev[i] && v.srcObject === prev[i].stream),
          w: v.videoWidth
        }));
        const sidOk = cur.length === 2 && prev.length === 2 && per.every(p => p.elSame && p.streamSame && p.w > 0);
        if (!sidOk) ok = false;
        details[sid.slice(0, 8)] = per;
      }
      return { ok, reloads: window.__soakReloads, details };
    })()`);
    if (!preserved.ok || preserved.reloads > 0) {
      summary.domDisruptionCount += 1;
      const errSubLog = await aTab.ev(`(window.__apiLog || []).filter(e => e.p.endsWith('/subscribe') || e.p.endsWith('/close'))`);
      await aTab.ev(`Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('SFU Media Diagnostics'))?.click()`);
      const diagText = await aTab.ev(`document.body.innerText.slice(document.body.innerText.indexOf('SFU Media Diagnostics'))`);
      throw new Error(`DOM/srcObject disruption on S1-S3 during S4 join: ${JSON.stringify({ preserved, errSubLog, diagText })}`);
    }

    // Hold all 4 students live briefly, then remove dynamic student cleanly
    await new Promise((r) => setTimeout(r, SOAK_MINUTES >= 10 ? 45_000 : 3000));
    await sTab4.ev(`(async () => {
      (window.__pcs || []).forEach(p => { try { p.close(); } catch {} });
      const tok = JSON.parse(localStorage.getItem('gtst_student_session')).token;
      await fetch('/api/live-invigilation/sessions/leave', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok },
        body: '{}'
      }).catch(() => {});
    })()`);
    activeStudentTabs.delete(dyn.meta.id);
    await sTab4.close();
    sTab4 = null;
    await aTab.wait(`Array.from(document.querySelectorAll('video[data-student-identity="student:${dyn.meta.id}"][data-has-live-track="true"]')).length === 0`, 20000).catch(() => {});
    await waitStudentsLive([ids.s1, ids.s2, ids.s3]);
    summary.studentsAddedRemoved += 1;
    await sampleHealth('S4_REMOVED');
  }

  async function runDisconnectRecoverCycle(mode = 'offline') {
    const beforeSessId = db.db.tables.live_proctoring_sessions.find((s) => s.candidate_id === ids.s3)?.browser_info?.sfu?.studentSessionId;
    const subsBeforeDc = await aTab.ev(`(window.__apiLog || []).filter(e => e.p.endsWith('/sfu/admin/subscribe')).length`);
    await aTab.ev(`(() => {
      window.__dcTracked = {};
      for (const sid of ${JSON.stringify([ids.s1, ids.s2])}) {
        const vids = Array.from(document.querySelectorAll('video[data-student-identity="student:' + sid + '"]'));
        window.__dcTracked[sid] = vids.map(v => ({ el: v, stream: v.srcObject }));
      }
    })()`);

    if (mode === 'pc_close') {
      await sTab3.ev(`(window.__pcs || []).forEach(p => { try { p.close(); } catch {} });`);
    } else {
      await sTab3.ev(`window.dispatchEvent(new Event('offline'));`);
      await sTab3.wait(`Boolean(Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Reconnect')))`, 20000);
    }
    await new Promise((r) => setTimeout(r, 2000));
    const peersOk = await aTab.ev(`(() => {
      for (const sid of ${JSON.stringify([ids.s1, ids.s2])}) {
        const cur = Array.from(document.querySelectorAll('video[data-student-identity="student:' + sid + '"]'));
        const prev = window.__dcTracked[sid] || [];
        if (cur.length !== 2 || !cur.every((v, i) => v === prev[i].el && v.srcObject === prev[i].stream && v.videoWidth > 0)) return false;
      }
      return true;
    })()`);
    assert.equal(peersOk, true, 'S1 & S2 stayed undisturbed during S3 disconnect');

    if (mode !== 'pc_close') {
      await sTab3.ev(`window.dispatchEvent(new Event('online'));`);
    }
    await sTab3.wait(`document.body.innerText.includes('Live Video Active')`, 45000);
    await aTab.wait(`(() => {
      const subs = (window.__apiLog || []).filter(e => e.p.endsWith('/sfu/admin/subscribe'));
      if (subs.length <= ${subsBeforeDc}) return false;
      const recent = subs.slice(${subsBeforeDc});
      const kindsForS3 = recent.flatMap(e => (e.subMeta || []).filter(m => m.studentId === ${JSON.stringify(ids.s3)}).flatMap(m => m.kinds || []));
      return kindsForS3.includes('camera') && kindsForS3.includes('screen');
    })()`, 45000);
    const afterSessId = db.db.tables.live_proctoring_sessions.find((s) => s.candidate_id === ids.s3)?.browser_info?.sfu?.studentSessionId;
    assert.ok(afterSessId && afterSessId !== beforeSessId, 'Expected fresh Cloudflare SFU sessionId for S3 after disconnect');
    await waitStudentsLive([ids.s1, ids.s2, ids.s3], 45000);
    const dcSubLog = await aTab.ev(`(window.__apiLog || []).filter(e => e.p.endsWith('/subscribe'))`);
    console.log('[SOAK DC SUB LOG]', JSON.stringify(dcSubLog));
    summary.studentDisconnectRecoveries += 1;
    await sampleHealth(mode === 'pc_close' ? 'S3_PC_RECOVERED' : 'S3_NET_RECOVERED');
  }

  async function runAdminRefreshAndFilterCycle() {
    const subsBefore = await aTab.ev(`(window.__apiLog || []).filter(e => e.p.endsWith('/sfu/admin/subscribe')).length`);
    await aTab.ev(`(() => {
      const inp = document.querySelector('input[placeholder*="Name, Reg ID"]');
      if (!inp) return;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, 'Aarav');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await new Promise((r) => setTimeout(r, 1200));
    await aTab.ev(`(() => {
      const inp = document.querySelector('input[placeholder*="Name, Reg ID"]');
      if (!inp) return;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, '');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitStudentsLive(Array.from(activeStudentTabs.keys()), 25000);
    const subsAfter = await aTab.ev(`(window.__apiLog || []).filter(e => e.p.endsWith('/sfu/admin/subscribe')).length`);
    assert.equal(subsAfter, subsBefore, `Search filter toggle must not recreate SFU subscriptions (${subsAfter} !== ${subsBefore})`);
    summary.filterChecks += 1;

    await aTab.reload();
    await aTab.wait(`document.body.innerText.includes('Multi-Student Stream Display Mode')`, 30000);
    await waitStudentsLive(Array.from(activeStudentTabs.keys()), 45000);
    summary.adminRefreshes += 1;
    await sampleHealth('ADMIN_RELOADED');
  }

  await sampleHealth('BASELINE');

  // Schedule lifecycle drills proportionally (3 full cycles in 60.5m, or 1 fast cycle in smoke mode)
  const addRemovePoints = SOAK_MINUTES >= 10 ? [3, 23, 43] : [0.15, 0.75];
  const disconnectPoints = SOAK_MINUTES >= 10 ? [10, 30, 50] : [0.45];
  const refreshPoints = SOAK_MINUTES >= 10 ? [16, 36, 56] : [1.15];
  const doneEvents = new Set();

  while (Date.now() < soakEndMs) {
    const sleepMs = Math.min(CHECK_INTERVAL_MS, Math.max(1000, soakEndMs - Date.now()));
    await new Promise((r) => setTimeout(r, sleepMs));
    const elapsedMin = (Date.now() - soakStartMs) / 60_000;
    let ranDrill = false;

    for (const [idx, min] of addRemovePoints.entries()) {
      const key = `addrm-${idx}`;
      if (!doneEvents.has(key) && elapsedMin >= min) {
        doneEvents.add(key);
        ranDrill = true;
        await runAddRemoveCycle(idx + 1);
      }
    }
    for (const [idx, min] of disconnectPoints.entries()) {
      const key = `dc-${idx}`;
      if (!doneEvents.has(key) && elapsedMin >= min) {
        doneEvents.add(key);
        ranDrill = true;
        await runDisconnectRecoverCycle(idx % 2 === 1 ? 'pc_close' : 'offline');
      }
    }
    for (const [idx, min] of refreshPoints.entries()) {
      const key = `adm-${idx}`;
      if (!doneEvents.has(key) && elapsedMin >= min) {
        doneEvents.add(key);
        ranDrill = true;
        await runAdminRefreshAndFilterCycle();
      }
    }

    if (!ranDrill) {
      await sampleHealth('STEADY');
    }
  }

  summary.elapsedMinutes = Number(((Date.now() - soakStartMs) / 60_000).toFixed(2));
  assert.ok(summary.studentsAddedRemoved >= 1, 'Expected at least 1 add/remove student cycle');
  assert.ok(summary.adminRefreshes >= 1, 'Expected at least 1 admin refresh cycle');
  assert.ok(summary.studentDisconnectRecoveries >= 1, 'Expected at least 1 student disconnect/reconnect cycle');
  assert.equal(summary.unexpectedBlankCount, 0, 'Unexpected blank video/screen feeds must be 0');
  assert.equal(summary.domDisruptionCount, 0, 'DOM/srcObject disruptions must be 0');

  console.log('\nPASS: Continuous Cloudflare SFU Soak Test Verified!');
  console.log(JSON.stringify(summary, null, 2));

  await sTab1.close().catch(() => {});
  await sTab2.close().catch(() => {});
  await sTab3.close().catch(() => {});
  if (sTab4) await sTab4.close().catch(() => {});
  await aTab.close().catch(() => {});
} finally {
  if (sock) try { sock.close(); } catch {}
  if (chrome && chrome.exitCode === null) {
    chrome.kill();
    await new Promise((r) => {
      chrome.once('exit', r);
      setTimeout(r, 2000);
    });
  }
  await new Promise((r) => sSrv.close(r)).catch(() => {});
  await new Promise((r) => aSrv.close(r)).catch(() => {});
  await closeSocketServer().catch(() => {});
  await new Promise((r) => apiServer.close(r)).catch(() => {});
  await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
