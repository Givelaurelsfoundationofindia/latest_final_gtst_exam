// End-to-End Staging Verification of GTST+ Live Invigilation & Student Communication
// Uses isolated in-memory Supabase + real Express backend + real built Student & Admin
// Vite bundles driven in headless Chrome via CDP. Never touches production .env or DB.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdtemp, rm, access } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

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

// Configure staging-only env in this child process (never modifies backend/.env)
process.env.STUDENT_JWT_SECRET = 'staging-e2e-student-jwt-secret-0123456789abcdef';
process.env.ADMIN_JWT_SECRET = 'staging-e2e-admin-jwt-secret-0123456789abcdef';
process.env.NODE_ENV = 'test';
process.env.LIVE_INVIGILATION_ENABLED = 'true';
process.env.LIVEKIT_URL = 'ws://127.0.0.1:59999';
process.env.LIVEKIT_API_KEY = 'lk_staging_api_key';
process.env.LIVEKIT_API_SECRET = 'lk_staging_api_secret_0123456789abcdef0123456789abcdef';
process.env.LIVE_INVIGILATION_ROOM_SHARD_SIZE = '50';

const jwt = require('../backend/node_modules/jsonwebtoken');
const { createMemorySupabase } = require('../backend/test/helpers/memorySupabase.js');

const now = new Date().toISOString();
const ids = {
  exam: crypto.randomUUID(),
  cls: crypto.randomUUID(),
  subject: crypto.randomUUID(),
  q1: crypto.randomUUID(),
  q2: crypto.randomUUID(),
  q3: crypto.randomUUID(),
  admin: crypto.randomUUID(),
  primaryStudent: crypto.randomUUID()
};

const candidates = [];
const examSessions = [];
const loginSessions = [];
const registrations = [];
const preflights = [];
const attemptQuestions = [];

for (let i = 0; i < 15; i += 1) {
  const cid = i === 0 ? ids.primaryStudent : crypto.randomUUID();
  const regId = `REG-STG-${String(i + 1).padStart(3, '0')}`;
  const fullName = i === 0 ? 'Aarav Staging' : `Staging Candidate ${String(i + 1).padStart(2, '0')}`;
  const sessionId = crypto.randomUUID();
  const loginSessionId = crypto.randomUUID();

  candidates.push({
    id: cid,
    registration_id: regId,
    full_name: fullName,
    student_class: '10',
    hall_ticket_number: `HT-STG-${100 + i}`,
    created_at: now
  });

  const deadlineAt = new Date(Date.now() + 30 * 60_000).toISOString();
  examSessions.push({
    id: sessionId,
    candidate_id: cid,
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
    total_questions: 3,
    max_score: 3,
    proctoring_warning_count: i === 0 ? 1 : 0
  });

  const qDefs = [
    {
      id: ids.q1,
      question_number: 1,
      question_text: 'Staging Q1: What is 12 + 8?',
      option_a: '18',
      option_b: '20',
      option_c: '22',
      option_d: '24',
      correct_option: 'B'
    },
    {
      id: ids.q2,
      question_number: 2,
      question_text: 'Staging Q2: What is 9 x 5?',
      option_a: '40',
      option_b: '45',
      option_c: '50',
      option_d: '55',
      correct_option: 'B'
    },
    {
      id: ids.q3,
      question_number: 3,
      question_text: 'Staging Q3: What is 100 / 4?',
      option_a: '20',
      option_b: '25',
      option_c: '30',
      option_d: '40',
      correct_option: 'B'
    }
  ];

  qDefs.forEach((qd, idx) => {
    attemptQuestions.push({
      id: crypto.randomUUID(),
      session_id: sessionId,
      question_id: qd.id,
      subject_id: ids.subject,
      subject_index: 0,
      question_index: idx,
      subject_key: 'mathematics',
      subject_name: 'Mathematics',
      question_number: qd.question_number,
      question_text: qd.question_text,
      passage: null,
      option_a: qd.option_a,
      option_b: qd.option_b,
      option_c: qd.option_c,
      option_d: qd.option_d,
      correct_option: qd.correct_option,
      position: idx,
      marks: 1
    });
  });

  loginSessions.push({
    candidate_id: cid,
    login_session_id: loginSessionId,
    created_at: now,
    last_seen_at: now,
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    token_expires_at: new Date(Date.now() + 3600_000).toISOString()
  });

  preflights.push({
    id: crypto.randomUUID(),
    candidate_id: cid,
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
    registration_id: regId,
    student_class: '10',
    payment_status: 'SUCCESS'
  });
}

const seed = {
  exams: [
    {
      id: ids.exam,
      exam_code: 'GTST-STAGING-2026',
      exam_name: 'GTST+ Staging Invigilation Exam',
      status: 'ACTIVE',
      seconds_per_question: 300,
      duration_minutes: 30,
      created_at: now
    }
  ],
  classes: [
    {
      id: ids.cls,
      exam_id: ids.exam,
      class_name: 'Class 10',
      created_at: now
    }
  ],
  subjects: [
    {
      id: ids.subject,
      class_id: ids.cls,
      subject_name: 'Mathematics',
      display_order: 1
    }
  ],
  questions: [
    {
      id: ids.q1,
      subject_id: ids.subject,
      question_text: 'Staging Q1: What is 12 + 8?',
      option_a: '18',
      option_b: '20',
      option_c: '22',
      option_d: '24',
      correct_option: 'B',
      marks: 1,
      created_at: now
    },
    {
      id: ids.q2,
      subject_id: ids.subject,
      question_text: 'Staging Q2: What is 9 x 5?',
      option_a: '40',
      option_b: '45',
      option_c: '50',
      option_d: '55',
      correct_option: 'B',
      marks: 1,
      created_at: now
    },
    {
      id: ids.q3,
      subject_id: ids.subject,
      question_text: 'Staging Q3: What is 100 / 4?',
      option_a: '20',
      option_b: '25',
      option_c: '30',
      option_d: '40',
      correct_option: 'B',
      marks: 1,
      created_at: now
    }
  ],
  admin_users: [
    {
      id: ids.admin,
      name: 'Chief Invigilator',
      email: 'invigilator@gtst.staging',
      password_hash: 'unused',
      role: 'admin',
      is_active: true
    }
  ],
  exam_candidates: candidates,
  exam_sessions: examSessions,
  exam_attempt_questions: attemptQuestions,
  exam_answers: [],
  exam_events: [
    {
      id: crypto.randomUUID(),
      session_id: examSessions[0].id,
      candidate_id: ids.primaryStudent,
      exam_id: ids.exam,
      event_type: 'TAB_SWITCH',
      event_message: 'Staging violation alert',
      warning_number: 1,
      is_violation: true,
      created_at: now
    }
  ],
  exam_preflight: preflights,
  student_presence: candidates.map((c) => ({
    candidate_id: c.id,
    stage: 'IN_EXAM',
    updated_at: now
  })),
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
  live_proctoring_rooms: [
    {
      id: crypto.randomUUID(),
      room_name: `gtst_invig_${ids.exam.slice(0, 8)}_c10_DEFAULT_s0`,
      exam_id: ids.exam,
      class_key: '10',
      class_name: 'Class 10',
      normalized_class: 10,
      slot_key: 'DEFAULT',
      slot_label: 'Default Slot',
      shard_index: 0,
      max_participants: 50,
      status: 'ACTIVE',
      created_at: now
    }
  ],
  live_proctoring_sessions: [],
  live_proctoring_permissions: [],
  live_proctoring_messages: [],
  live_proctoring_calls: [],
  live_proctoring_events: [],
  live_proctoring_admin_actions: []
};

// Pre-connect Candidates 2..15 so pagination (15 connected candidates across 2 pages) is ready
const defaultRoomId = seed.live_proctoring_rooms[0].id;
for (let i = 1; i < 15; i += 1) {
  seed.live_proctoring_sessions.push({
    id: crypto.randomUUID(),
    candidate_id: candidates[i].id,
    exam_id: ids.exam,
    exam_session_id: examSessions[i].id,
    room_id: defaultRoomId,
    livekit_identity: `student:${candidates[i].id}`,
    slot_key: 'DEFAULT',
    slot_label: 'Default Slot',
    connection_status: 'CONNECTED',
    camera_status: 'ACTIVE',
    mic_permission_status: 'PROMPT',
    last_heartbeat_at: now,
    started_at: now,
    created_at: now,
    updated_at: now
  });
}

const db = createMemorySupabase(seed);
const registrationDb = createMemorySupabase({ registrations });

for (const [file, client] of [['examSupabase.js', db], ['registrationSupabase.js', registrationDb]]) {
  const filename = require.resolve(`../backend/src/config/${file}`);
  require.cache[filename] = { id: filename, filename, loaded: true, exports: client };
}

const app = require('../backend/src/server.js');
const apiServer = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const apiOrigin = `http://127.0.0.1:${apiServer.address().port}`;

function createStaticProxyServer(distDir) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/')) {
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
      const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '');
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
}

const studentServer = createStaticProxyServer(studentDistDir);
const adminServer = createStaticProxyServer(adminDistDir);
await new Promise((resolve) => studentServer.listen(0, '127.0.0.1', resolve));
await new Promise((resolve) => adminServer.listen(0, '127.0.0.1', resolve));

const studentOrigin = `http://127.0.0.1:${studentServer.address().port}`;
const adminOrigin = `http://127.0.0.1:${adminServer.address().port}`;

const primaryStudentJwt = jwt.sign(
  {
    candidateId: ids.primaryStudent,
    registrationId: 'REG-STG-001',
    studentClass: '10',
    typ: 'student',
    loginSessionId: loginSessions[0].login_session_id
  },
  process.env.STUDENT_JWT_SECRET,
  { algorithm: 'HS256', expiresIn: '2h' }
);

const adminJwt = jwt.sign(
  { adminId: ids.admin, role: 'admin', typ: 'admin' },
  process.env.ADMIN_JWT_SECRET,
  { algorithm: 'HS256', expiresIn: '2h' }
);

const profile = await mkdtemp(path.join(rootDir, '.tmp-staging-invig-'));
let chrome;
let socket;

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
      `--user-data-dir=${profile}`,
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
      }, 15000);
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
    }
  });

  async function createTab(originUrl, initScript) {
    const target = await send('Target.createTarget', {
      url: 'about:blank'
    });
    const { sessionId } = await send('Target.attachToTarget', {
      targetId: target.targetId,
      flatten: true
    });
    await send('Page.enable', {}, sessionId);
    await send('Runtime.enable', {}, sessionId);
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false
    }, sessionId);

    const rewriteFetch = `
      const __origFetch = window.fetch.bind(window);
      window.fetch = (input, init = {}) => {
        const rawUrl = typeof input === 'string' ? input : input.url;
        const parsed = new URL(rawUrl, location.href);
        if (parsed.pathname.startsWith('/api/')) {
          return __origFetch(location.origin + parsed.pathname + parsed.search, init);
        }
        return __origFetch(input, init);
      };
      ${initScript || ''}
    `;
    await send('Page.addScriptToEvaluateOnNewDocument', { source: rewriteFetch }, sessionId);

    const evaluate = async (expression) => {
      const res = await send(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true },
        sessionId
      );
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
      }
      return res.result?.value;
    };

    const waitFor = async (predicateJs, label, timeoutMs = 15000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        try {
          const val = await evaluate(`Boolean(document.body) && (${predicateJs})`);
          if (val) return val;
        } catch {
          // Document still loading or predicate transient error
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      const bodyText = await evaluate('document.body ? document.body.innerText : ""').catch(() => '');
      throw new Error(`Timeout waiting for ${label}. Body:\n${bodyText.slice(0, 600)}`);
    };

    const screenshot = async (filename) => {
      const { data } = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
      const outPath = path.join(artifactDir, filename);
      await writeFile(outPath, Buffer.from(data, 'base64'));
      return outPath;
    };

    return {
      sessionId,
      navigate: (urlPath) => send('Page.navigate', { url: `${originUrl}${urlPath}` }, sessionId),
      evaluate,
      waitFor,
      screenshot
    };
  }

  // Open Student Tab with authenticated session and system check gates pre-hydrated
  const studentStudentObj = {
    id: ids.primaryStudent,
    name: 'Aarav Staging',
    registrationId: 'REG-STG-001',
    hallTicketNumber: 'HT-STG-100',
    class: '10',
    examDate: '2026-11-15',
    examName: 'GTST+ Staging Invigilation Exam'
  };

  const studentTab = await createTab(
    studentOrigin,
    `
      localStorage.setItem('gtst_student_session', JSON.stringify({
        token: ${JSON.stringify(primaryStudentJwt)},
        student: ${JSON.stringify(studentStudentObj)}
      }));
      localStorage.setItem('gtst_exam_gates', JSON.stringify({
        registrationId: 'REG-STG-001',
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

  const adminTab = await createTab(
    adminOrigin,
    `
      localStorage.setItem('adminToken', ${JSON.stringify(adminJwt)});
    `
  );

  // =========================================================================
  // STEP 1: Student enters /exam -> Privacy Notice & Webcam Connection
  // =========================================================================
  await studentTab.navigate('/exam');
  await studentTab.waitFor(
    `document.body.innerText.includes('Live Examination Video Invigilation Notice') && document.body.innerText.includes('Staging Q1: What is 12 + 8?')`,
    'student exam question + privacy notice modal'
  );
  await studentTab.screenshot('stg_01_student_privacy_notice.png');

  await studentTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('I Understand & Continue Exam')).click();
  `);
  await studentTab.waitFor(
    `document.body.innerText.includes('Live Video Active')`,
    'student Live Video Active status badge'
  );
  await studentTab.screenshot('stg_02_student_exam_and_camera_connected.png');

  // =========================================================================
  // STEP 2: Admin opens Live Invigilation Overview & Paginated Video Grid
  // =========================================================================
  await adminTab.navigate('/');
  await adminTab.waitFor(
    `document.body.innerText.includes('Live Invigilation')`,
    'admin sidebar Live Invigilation item'
  );
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button, a')).find(el => el.innerText.trim() === 'Live Invigilation').click();
  `);
  await adminTab.waitFor(
    `document.body.innerText.includes('Aarav Staging') && document.body.innerText.includes('Live Candidate Roster (15)')`,
    'admin Live Invigilation Overview with 15 candidates'
  );
  await adminTab.screenshot('stg_03_admin_overview_dashboard.png');

  // Switch to 2. Live Video Grid and verify Page 1 of 2 -> Page 2 of 2
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('2. Live Video Grid')).click();
  `);
  await adminTab.waitFor(
    `document.body.innerText.includes('Page 1 of 2 (15 candidates)')`,
    'admin Live Video Grid Page 1 of 2'
  );
  await adminTab.screenshot('stg_04_admin_video_grid_page1.png');

  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Next')).click();
  `);
  await adminTab.waitFor(
    `document.body.innerText.includes('Page 2 of 2 (15 candidates)') && document.body.innerText.includes('Staging Candidate 15')`,
    'admin Live Video Grid Page 2 of 2'
  );
  await adminTab.screenshot('stg_05_admin_video_grid_page2.png');

  // Return to Page 1
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Prev')).click();
  `);
  await adminTab.waitFor(
    `document.body.innerText.includes('Page 1 of 2') && document.body.innerText.includes('Aarav Staging')`,
    'admin Live Video Grid back to Page 1'
  );

  // =========================================================================
  // STEP 3: Admin opens Individual Student's Live Video
  // =========================================================================
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('VIEW STUDENT')).click();
  `);
  await adminTab.waitFor(
    `document.body.innerText.includes('Direct Student Communication') && document.body.innerText.includes('REQUEST AUDIO') && document.body.innerText.includes('Aarav Staging')`,
    'admin Individual Student Monitoring view'
  );
  await adminTab.screenshot('stg_06_admin_individual_student.png');

  // =========================================================================
  // STEP 4 & 5: Admin initiates text communication -> Student replies
  // =========================================================================
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim() === 'Please look directly at your screen.').click();
  `);
  await adminTab.waitFor(
    `document.body.innerText.includes('SENT') || document.body.innerText.includes('DELIVERED')`,
    'admin sent preset message'
  );
  await adminTab.screenshot('stg_07_admin_sent_message.png');

  // Student receives unread badge and opens message drawer
  await studentTab.waitFor(
    `Array.from(document.querySelectorAll('button')).some(b => b.innerText.includes('Messages') && b.innerText.includes('1'))`,
    'student unread message badge (1)'
  );
  await studentTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Messages')).click();
  `);
  await studentTab.waitFor(
    `document.body.innerText.includes('Please look directly at your screen.')`,
    'student message drawer showing invigilator message'
  );
  await studentTab.screenshot('stg_08_student_received_message.png');

  // Student types and sends reply
  await studentTab.evaluate(`
    const input = document.querySelector('input[placeholder="Reply to invigilator..."]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'I am looking directly at the screen now.');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.form.requestSubmit();
  `);
  await studentTab.waitFor(
    `document.body.innerText.includes('I am looking directly at the screen now.')`,
    'student reply rendered in drawer'
  );

  // Admin sees student's reply marked READ
  await adminTab.waitFor(
    `document.body.innerText.includes('I am looking directly at the screen now.') && document.body.innerText.includes('READ')`,
    'admin sees student reply with READ status'
  );
  await adminTab.screenshot('stg_09_admin_received_reply.png');

  // =========================================================================
  // STEP 6 & 7: Admin requests two-way audio -> Student declines, then accepts
  // =========================================================================
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('REQUEST AUDIO')).click();
  `);
  await studentTab.waitFor(
    `document.body.innerText.includes('Incoming Two-Way Audio Call Request')`,
    'student incoming audio call modal (1st request)'
  );
  await studentTab.screenshot('stg_10_student_incoming_audio_modal.png');

  // Student declines first call
  await studentTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim() === 'Decline').click();
  `);
  await studentTab.waitFor(
    `!document.body.innerText.includes('Incoming Two-Way Audio Call Request')`,
    'student declined audio modal closed'
  );

  // Admin requests audio a second time -> Student accepts
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('REQUEST AUDIO')).click();
  `);
  await studentTab.waitFor(
    `document.body.innerText.includes('Incoming Two-Way Audio Call Request')`,
    'student incoming audio call modal (2nd request)'
  );
  await studentTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Accept & Enable Mic')).click();
  `);
  await studentTab.waitFor(
    `document.body.innerText.includes('Two-Way Invigilator Audio Active — Your Microphone Is On')`,
    'student active two-way audio banner'
  );
  await studentTab.screenshot('stg_11_student_active_audio_call.png');

  await adminTab.waitFor(
    `document.body.innerText.includes('Two-Way Audio Call Active with Aarav Staging')`,
    'admin active two-way audio banner'
  );
  await adminTab.screenshot('stg_12_admin_active_audio_call.png');

  // Admin ends audio call
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('End Audio Call')).click();
  `);
  await studentTab.waitFor(
    `!document.body.innerText.includes('Two-Way Invigilator Audio Active')`,
    'student active audio banner cleared after admin ends call'
  );

  // =========================================================================
  // STEP 8: Camera disconnection and reconnection
  // =========================================================================
  // Simulate student camera disconnection via status endpoint & UI reconnect button
  const primarySession = db.db.tables.live_proctoring_sessions.find((s) => s.candidate_id === ids.primaryStudent);
  assert.ok(primarySession, 'Primary student live session exists');

  await studentTab.evaluate(`
    fetch('/api/live-invigilation/sessions/status', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + JSON.parse(localStorage.getItem('gtst_student_session')).token
      },
      body: JSON.stringify({
        liveSessionId: ${JSON.stringify(primarySession.id)},
        connectionStatus: 'DISCONNECTED',
        cameraStatus: 'DISABLED',
        dedupeKey: 'stg-cam-disconnect-1'
      })
    });
  `);

  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('3. Individual Student')).click();
  `);
  await adminTab.waitFor(
    `document.body.innerText.includes('CAMERA_DISABLED')`,
    'admin sees CAMERA_DISABLED event in student event feed'
  );
  await adminTab.screenshot('stg_13_admin_camera_disconnect_detected.png');

  // Reconnect student camera
  await studentTab.evaluate(`
    fetch('/api/live-invigilation/sessions/join', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + JSON.parse(localStorage.getItem('gtst_student_session')).token
      },
      body: JSON.stringify({
        liveSessionId: ${JSON.stringify(primarySession.id)},
        cameraStatus: 'ACTIVE',
        cameraPermission: 'GRANTED',
        dedupeKey: 'stg-cam-reconnect-1'
      })
    });
  `);
  await adminTab.waitFor(
    `document.body.innerText.includes('VIDEO_RECONNECTED')`,
    'admin sees VIDEO_RECONNECTED event in student event feed'
  );

  // =========================================================================
  // STEP 9: Admin Activity History records all interventions
  // =========================================================================
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('5. Activity History')).click();
  `);
  await adminTab.waitFor(
    `(document.body.innerText.includes('VIEW_INDIVIDUAL_STUDENT') || document.body.innerText.includes('VIEW_STUDENT_VIDEO') || document.body.innerText.includes('VIEW_STUDENT_DETAIL')) &&
     document.body.innerText.includes('SEND_MESSAGE') &&
     document.body.innerText.includes('REQUEST_AUDIO_CALL') &&
     document.body.innerText.includes('END_AUDIO_CALL') &&
     document.body.innerText.includes('Status: DECLINED') &&
     document.body.innerText.includes('Status: ENDED')`,
    'admin Activity History showing all interventions and call records'
  );
  await adminTab.screenshot('stg_14_admin_activity_history.png');

  // =========================================================================
  // STEP 10: Existing exam timer, questions, answer autosaving & submission
  // =========================================================================
  // Close student chat drawer if open and answer all 3 questions + submit
  await studentTab.evaluate(`
    const closeBtn = document.querySelector('button[aria-label="Close messages"]');
    if (closeBtn) closeBtn.click();
  `);

  const expectedQuestions = [
    'Staging Q1: What is 12 + 8?',
    'Staging Q2: What is 9 x 5?',
    'Staging Q3: What is 100 / 4?'
  ];

  for (let idx = 0; idx < expectedQuestions.length; idx += 1) {
    const expectedQ = expectedQuestions[idx];
    await studentTab.waitFor(
      `document.body.innerText.includes(${JSON.stringify(expectedQ)})`,
      `question text: ${expectedQ}`
    );
    await studentTab.evaluate(`
      document.querySelectorAll('input[type=radio]')[1].click();
    `);
    await studentTab.waitFor(
      `document.body.innerText.includes('Answer saved.')`,
      `answer autosaved for Q${idx + 1}`
    );
    if (idx < expectedQuestions.length - 1) {
      await studentTab.evaluate(`
        Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Next' && !b.disabled).click();
      `);
    } else {
      await studentTab.evaluate(`
        Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Save & Submit') && !b.disabled).click();
      `);
    }
  }

  await studentTab.waitFor(
    `document.body.innerText.includes('Exam Completed Successfully')`,
    'student exam completion screen'
  );
  await studentTab.screenshot('stg_15_student_exam_submitted.png');

  console.log('STAGING_E2E_SUCCESS');
} finally {
  try {
    socket?.close();
  } catch {}
  try {
    chrome?.kill();
  } catch {}
  studentServer.closeAllConnections?.();
  adminServer.closeAllConnections?.();
  apiServer.closeAllConnections?.();
  await new Promise((r) => studentServer.close(r));
  await new Promise((r) => adminServer.close(r));
  await new Promise((r) => apiServer.close(r));
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}

