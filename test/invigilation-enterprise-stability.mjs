import { createServer } from 'node:http';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import assert from 'node:assert/strict';

const rootDir = path.resolve(import.meta.dirname, '..');
const require = createRequire(path.join(rootDir, 'package.json'));
const studentDistDir = path.join(rootDir, 'dist');
const adminDistDir = path.join(rootDir, 'admin-frontend', 'dist');
const chromePath = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

// Load Cloudflare credentials from backend/.env if present (never logged)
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
  // Expect environment variables directly in CI
}

if (!process.env.CLOUDFLARE_REALTIME_APP_ID || !process.env.CLOUDFLARE_REALTIME_API_TOKEN) {
  throw new Error('CLOUDFLARE_REALTIME_APP_ID and CLOUDFLARE_REALTIME_API_TOKEN are required');
}

process.env.STUDENT_JWT_SECRET = 'ent-student-jwt-secret-0123456789abcdef';
process.env.ADMIN_JWT_SECRET = 'ent-admin-jwt-secret-0123456789abcdef';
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
  { id: ids.s1, regId: 'REG-E-001', fullName: 'Aarav Ent', ht: 'HT-E-1' },
  { id: ids.s2, regId: 'REG-E-002', fullName: 'Bhavna Ent', ht: 'HT-E-2' },
  { id: ids.s3, regId: 'REG-E-003', fullName: 'Chirag Ent', ht: 'HT-E-3' },
  { id: ids.s4, regId: 'REG-E-004', fullName: 'Deepika Ent', ht: 'HT-E-4' }
];
const deadlineAt = new Date(Date.now() + 60 * 60_000).toISOString();
const seed = {
  exams: [{ id: ids.exam, exam_code: 'ENT26', exam_name: 'Enterprise Invig Test', status: 'ACTIVE', seconds_per_question: 300, duration_minutes: 60, created_at: now }],
  classes: [{ id: ids.cls, exam_id: ids.exam, class_name: 'Class 10', created_at: now }],
  subjects: [{ id: ids.subject, class_id: ids.cls, subject_name: 'Science', display_order: 1 }],
  questions: [{ id: ids.q1, subject_id: ids.subject, question_text: 'Q1?', option_a: 'A', option_b: 'B', option_c: 'C', option_d: 'D', correct_option: 'A', marks: 1, created_at: now }],
  admin_users: [{ id: ids.admin, name: 'Enterprise Admin', email: 'entadmin@test.com', password_hash: 'x', role: 'admin', is_active: true }],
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
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    token_expires_at: new Date(Date.now() + 3600_000).toISOString()
  });
  seed.exam_preflight.push({ id: crypto.randomUUID(), candidate_id: st.id, exam_id: ids.exam, camera_check: true, microphone_check: true, fullscreen_check: false, system_check_completed_at: now, rules_accepted_at: now, created_at: now, updated_at: now });
  seed.student_presence.push({ candidate_id: st.id, stage: 'IN_EXAM', updated_at: now });
  registrations.push({ id: crypto.randomUUID(), registration_id: st.regId, student_class: '10', payment_status: 'SUCCESS' });
  studentJwts.push(jwt.sign({ candidateId: st.id, registrationId: st.regId, studentClass: '10', typ: 'student', loginSessionId: lid }, process.env.STUDENT_JWT_SECRET, { algorithm: 'HS256', expiresIn: '2h' }));
}
const adminJwt = jwt.sign({ adminId: ids.admin, role: 'admin', typ: 'admin' }, process.env.ADMIN_JWT_SECRET, { algorithm: 'HS256', expiresIn: '2h' });

const db = createMemorySupabase(seed);
const regDb = createMemorySupabase({ registrations });
for (const [file, client] of [['examSupabase.js', db], ['registrationSupabase.js', regDb]]) {
  const f = require.resolve(path.join(rootDir, 'backend/src/config', file));
  require.cache[f] = { id: f, filename: f, loaded: true, exports: client };
}

const app = require(path.join(rootDir, 'backend/src/server.js'));
const apiServer = createServer(app);
initSocketServer(apiServer, { corsOrigin: (_o, cb) => cb(null, true) });
await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
const apiPort = apiServer.address().port;
const apiOrigin = `http://127.0.0.1:${apiPort}`;

function createProxy(distDir, prefix = '') {
  const srv = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/socket.io')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const buf = Buffer.concat(chunks);
      const h = { ...req.headers };
      delete h.host;
      delete h.origin;
      delete h.referer;
      const up = await fetch(`${apiOrigin}${url.pathname}${url.search}`, {
        method: req.method,
        headers: h,
        ...(buf.length && !['GET', 'HEAD'].includes(req.method) ? { body: buf } : {})
      });
      res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') || 'application/json' });
      res.end(Buffer.from(await up.arrayBuffer()));
      return;
    }
    let p = decodeURIComponent(url.pathname);
    if (prefix && p.startsWith(prefix)) p = p.slice(prefix.length) || '/';
    const c = path.resolve(distDir, p.replace(/^\/+/, ''));
    const f = path.extname(c) ? c : path.join(distDir, 'index.html');
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.wasm': 'application/wasm' };
    try {
      const data = await readFile(f);
      res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream' });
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

const profileDir = await mkdtemp(path.join(rootDir, '.tmp-ent-'));
let chrome;
let sock;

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
    { stdio: ['ignore', 'ignore', 'pipe'] }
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
      pend.set(id, { res, rej });
      sock.send(JSON.stringify({ id, method, params, ...(sid ? { sessionId: sid } : {}) }));
    });
  sock.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id) {
      const p = pend.get(m.id);
      pend.delete(m.id);
      m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
    }
  });

  async function openTab(orig, lsScript) {
    const ctx = await cdp('Target.createBrowserContext');
    const t = await cdp('Target.createTarget', { url: 'about:blank', browserContextId: ctx.browserContextId });
    const { sessionId } = await cdp('Target.attachToTarget', { targetId: t.targetId, flatten: true });
    await cdp('Page.enable', {}, sessionId);
    await cdp('Runtime.enable', {}, sessionId);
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
              setInterval(() => {
                ctx2.fillStyle = '#0369a1';
                ctx2.fillRect(0, 0, 640, 360);
                ctx2.fillStyle = '#fff';
                ctx2.fillText('SCREEN ' + Date.now(), 20, 40);
              }, 200);
              return c.captureStream(10);
            };
          }
        })();
        ${lsScript}
      `
    }, sessionId);

    const ev = async (expr) =>
      (await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId)).result?.value;
    const wait = async (p, ms = 30000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (await ev(`Boolean(document.body) && (${p})`)) return true;
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error(`wait timeout: ${p}`);
    };
    return {
      nav: (u) => cdp('Page.navigate', { url: orig + u }, sessionId),
      reload: () => cdp('Page.reload', {}, sessionId),
      close: () => cdp('Target.closeTarget', { targetId: t.targetId }),
      ev,
      wait
    };
  }

  async function startStudent(idx) {
    const st = studentsMeta[idx];
    const tab = await openTab(
      sOrig,
      `localStorage.setItem('gtst_student_session', JSON.stringify({ token: ${JSON.stringify(studentJwts[idx])}, student: { id: ${JSON.stringify(st.id)}, name: ${JSON.stringify(st.fullName)}, registrationId: ${JSON.stringify(st.regId)}, class: '10', examName: 'Enterprise Invig Test' } })); localStorage.setItem('gtst_exam_gates', JSON.stringify({ registrationId: ${JSON.stringify(st.regId)}, cameraReady: true, microphoneReady: true, fullscreenReady: true, termsAccepted: true, systemCheckComplete: true, proctoringAcknowledged: true, examFlowActive: true }));`
    );
    await tab.nav('/exam');
    await tab.wait(`document.body.innerText.includes('I Understand & Continue Exam')`);
    await tab.ev(`Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('I Understand & Continue Exam')).click()`);
    await tab.wait(`document.body.innerText.includes('Live Video Active')`);
    await tab.ev(`Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Share My Screen')).click()`);
    await tab.wait(`document.body.innerText.includes('Screen Shared')`);
    return tab;
  }

  console.log('[TEST A] Starting Student 1, 2, 3 with live camera + screen sharing...');
  const sTab1 = await startStudent(0);
  const sTab2 = await startStudent(1);
  const sTab3 = await startStudent(2);

  const aTab = await openTab(aOrig, `localStorage.setItem('adminToken', ${JSON.stringify(adminJwt)});`);
  await aTab.nav('/admin/');
  await aTab.wait(`document.body.innerText.includes('Live Invigilation')`);
  await aTab.ev(`Array.from(document.querySelectorAll('button, a')).find(el => el.innerText.trim() === 'Live Invigilation').click()`);
  await aTab.wait(`document.body.innerText.includes('2. Live Video Grid')`);
  await aTab.ev(`Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('2. Live Video Grid')).click()`);

  const waitStudentsLive = async (studentIds, ms = 35000) => {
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
  console.log('[TEST A PASS] Students 1, 2, 3 all live (6 video feeds playing simultaneously).');

  // Snapshot S1, S2, S3 DOM element + srcObject refs + attach emptied/loadstart counters
  await aTab.ev(`(() => {
    const trackedIds = ${JSON.stringify([ids.s1, ids.s2, ids.s3])};
    window.__tracked = {};
    window.__reloadsDetected = 0;
    for (const sid of trackedIds) {
      const vids = Array.from(document.querySelectorAll('video[data-student-identity="student:' + sid + '"]'));
      window.__tracked[sid] = vids.map(v => ({ el: v, stream: v.srcObject }));
      vids.forEach(v => {
        v.addEventListener('emptied', () => { window.__reloadsDetected += 1; });
        v.addEventListener('loadstart', () => { window.__reloadsDetected += 1; });
      });
    }
  })()`);

  const checkPreserved = async (studentIds) =>
    aTab.ev(`(() => {
      const checkIds = ${JSON.stringify(studentIds)};
      const details = {};
      let allOk = true;
      for (const sid of checkIds) {
        const cur = Array.from(document.querySelectorAll('video[data-student-identity="student:' + sid + '"]'));
        const prev = window.__tracked[sid] || [];
        const intact = cur.length === 2 && prev.length === 2 && cur.every((v, i) =>
          v === prev[i].el && v.srcObject === prev[i].stream && v.getAttribute('data-has-live-track') === 'true' && v.videoWidth > 0
        );
        if (!intact) allOk = false;
        details[sid.slice(0, 8)] = { intact, curTime: cur.map(v => Number(v.currentTime.toFixed(2))) };
      }
      return { allOk, reloadsDetected: window.__reloadsDetected, details };
    })()`);

  console.log('[TEST B] Connecting Student 4 dynamically while S1, S2, S3 stay live...');
  const sTab4 = await startStudent(3);
  await waitStudentsLive([ids.s1, ids.s2, ids.s3, ids.s4]);
  await new Promise((r) => setTimeout(r, 4000));
  const afterS4 = await checkPreserved([ids.s1, ids.s2, ids.s3]);
  console.log('[TEST B EVIDENCE]', JSON.stringify(afterS4));
  assert.equal(afterS4.allOk, true, 'S1, S2, S3 video DOM & srcObject must remain 100% untouched when S4 joins!');
  assert.equal(afterS4.reloadsDetected, 0, 'Zero loadstart/emptied events allowed on S1, S2, S3 when S4 joins!');

  console.log('[TEST G + C + D + H] Stopping S3 screen share, disconnecting S3, and recovering S3 while S1 & S2 stay untouched...');
  await sTab3.ev(`Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Screen Shared')).click()`);
  await sTab3.wait(`document.body.innerText.includes('Share My Screen')`);
  // Simulate S3 WebRTC connection failure / disconnect -> automatic recovery
  await sTab3.ev(`window.__pcs.forEach(p => { try { p.close(); } catch {} })`);
  await new Promise((r) => setTimeout(r, 2500));
  const duringS3Drop = await checkPreserved([ids.s1, ids.s2]);
  assert.equal(duringS3Drop.allOk, true, 'S1 & S2 must remain 100% undisturbed when S3 disconnects!');

  // Re-share S3 screen once student SFU creates & connects a brand-new RTCPeerConnection
  const subsBeforeS3Recover = await aTab.ev(`window.__apiLog.filter(e => e.p.endsWith('/sfu/admin/subscribe')).length`);
  await sTab3.wait(`window.__pcs.length >= 2 && document.body.innerText.includes('Live Video Active')`, 30000);
  await sTab3.ev(`Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Share My Screen'))?.click()`);
  await sTab3.wait(`document.body.innerText.includes('Screen Shared')`);
  // Wait until Admin actually pulls S3's newly recovered camera + screen tracks via /sfu/admin/subscribe
  await aTab.wait(`(() => {
    const subs = window.__apiLog.filter(e => e.p.endsWith('/sfu/admin/subscribe'));
    if (subs.length <= ${subsBeforeS3Recover}) return false;
    const recent = subs.slice(${subsBeforeS3Recover});
    const kindsForS3 = recent.flatMap(e => (e.subMeta || []).filter(m => m.studentId === ${JSON.stringify(ids.s3)}).flatMap(m => m.kinds || []));
    return kindsForS3.includes('camera') && kindsForS3.includes('screen');
  })()`, 30000);
  await waitStudentsLive([ids.s1, ids.s2, ids.s3, ids.s4]);
  await new Promise((r) => setTimeout(r, 1500));
  const afterS3Recover = await checkPreserved([ids.s1, ids.s2]);
  assert.equal(afterS3Recover.allOk, true, 'S1 & S2 untouched during S3 full WebRTC drop + recovery!');
  console.log('[TEST C/D/G/H PASS] Student 3 recovered cleanly without disrupting S1 or S2.');

  console.log('[FILTER PRESERVATION] Testing search filter toggle without duplicate SFU subscriptions...');
  const subsBeforeFilter = await aTab.ev(`window.__apiLog.filter(e => e.p.endsWith('/sfu/admin/subscribe')).length`);
  const logBeforeFilter = await aTab.ev(`window.__apiLog`);
  await aTab.ev(`(() => {
    const inp = document.querySelector('input[placeholder*="Name, Reg ID"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(inp, 'Aarav');
    inp.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await new Promise((r) => setTimeout(r, 1500));
  await aTab.ev(`(() => {
    const inp = document.querySelector('input[placeholder*="Name, Reg ID"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(inp, '');
    inp.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitStudentsLive([ids.s1, ids.s2, ids.s3, ids.s4]);
  const logAfterFilter = await aTab.ev(`window.__apiLog`);
  const subsAfterFilter = logAfterFilter.filter((e) => e.p.endsWith('/sfu/admin/subscribe')).length;
  if (subsAfterFilter !== subsBeforeFilter) {
    console.log('[FILTER DEBUG BEFORE]', JSON.stringify(logBeforeFilter));
    console.log('[FILTER DEBUG AFTER]', JSON.stringify(logAfterFilter));
  }
  assert.equal(subsAfterFilter, subsBeforeFilter, 'Clearing search filter must NOT re-subscribe active cached streams!');

  console.log('[TEST E] Reloading Admin Dashboard directly on Grid tab & verifying auto-restore + diagnostics...');
  await aTab.reload();
  await aTab.wait(`document.body.innerText.includes('Multi-Student Stream Display Mode')`, 25000);
  await waitStudentsLive([ids.s1, ids.s2, ids.s3, ids.s4], 35000);

  // Verify sustained streaming for 15s + SFU Diagnostics Drawer
  await new Promise((r) => setTimeout(r, 15000));
  await waitStudentsLive([ids.s1, ids.s2, ids.s3, ids.s4], 10000);
  await aTab.ev(`Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('SFU Media Diagnostics')).click()`);
  const diagText = await aTab.ev(`document.body.innerText`);
  assert.ok(diagText.includes('[SFU_CONNECTED]') && diagText.includes('[CAMERA_SUBSCRIBED]'), 'Diagnostics panel must show SFU lifecycle logs');
  assert.ok(!diagText.includes(process.env.CLOUDFLARE_REALTIME_API_TOKEN), 'Diagnostics must never expose secrets');

  console.log('\nPASS: Enterprise Live Invigilation Stability & Zero-Disruption Suite verified!');
  console.log(JSON.stringify({
    testA_3StudentsCamScreen: true,
    testB_4thStudentZeroDisruption: afterS4.allOk && afterS4.reloadsDetected === 0,
    testCDGH_disconnectAndAutoRecoveryZeroDisruption: afterS3Recover.allOk,
    filterSearchZeroResubscribe: subsAfterFilter === subsBeforeFilter,
    testE_adminReloadRestoreAndSustained: true,
    diagnosticsPopulatedAndSanitized: true
  }, null, 2));

  await sTab1.close().catch(() => {});
  await sTab2.close().catch(() => {});
  await sTab3.close().catch(() => {});
  await sTab4.close().catch(() => {});
  await aTab.close().catch(() => {});
} finally {
  if (sock) try { sock.close(); } catch {}
  if (chrome) try { chrome.kill(); } catch {}
  await new Promise((r) => sSrv.close(r)).catch(() => {});
  await new Promise((r) => aSrv.close(r)).catch(() => {});
  await closeSocketServer().catch(() => {});
  await new Promise((r) => apiServer.close(r)).catch(() => {});
  await rm(profileDir, { recursive: true, force: true }).catch(() => {});
}
