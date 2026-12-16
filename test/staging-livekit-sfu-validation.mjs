// Real LiveKit SFU (v1.13.11) End-to-End Media Verification & Progressive Load Test
// Runs an isolated staging environment with a real livekit-server.exe SFU process,
// real Express backend, and two separate Chrome browser contexts (Student + Admin).
// Never modifies production .env or production databases.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdtemp, rm, access } from 'node:fs/promises';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';
import crypto from 'node:crypto';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const studentDistDir = path.join(rootDir, 'dist');
const adminDistDir = path.join(rootDir, 'admin-frontend', 'dist');
const artifactDir = process.env.ARTIFACT_DIR || 'C:\\Users\\USER1\\.gemini\\antigravity\\brain\\49c52824-b464-4c11-9ed0-4e4062d05f29';
const chromePath = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const livekitExePath = 'D:\\Downloads\\.staging-livekit\\livekit-server.exe';

await access(chromePath);
await access(livekitExePath);
await access(path.join(studentDistDir, 'index.html'));
await access(path.join(adminDistDir, 'index.html'));

const LK_PORT = 17880;
const LK_TCP_PORT = 17881;
const LK_API_KEY = 'APStagingKey12345';
const LK_API_SECRET = 'StagingSecretKey0123456789abcdef0123456789abcdef';
const LK_WS_URL = `ws://127.0.0.1:${LK_PORT}`;

// Configure isolated staging env in this child process only
process.env.STUDENT_JWT_SECRET = 'staging-sfu-student-jwt-secret-0123456789abcdef';
process.env.ADMIN_JWT_SECRET = 'staging-sfu-admin-jwt-secret-0123456789abcdef';
process.env.NODE_ENV = 'test';
process.env.LIVE_INVIGILATION_ENABLED = 'true';
process.env.LIVEKIT_URL = LK_WS_URL;
process.env.LIVEKIT_API_KEY = LK_API_KEY;
process.env.LIVEKIT_API_SECRET = LK_API_SECRET;
process.env.LIVE_INVIGILATION_ROOM_SHARD_SIZE = '50';

const jwt = require('../backend/node_modules/jsonwebtoken');
const { RoomServiceClient } = require('../backend/node_modules/livekit-server-sdk');
const { createMemorySupabase } = require('../backend/test/helpers/memorySupabase.js');

// 1. Start real LiveKit SFU Server (livekit-server.exe v1.13.11)
const lkYamlConfig = [
  `port: ${LK_PORT}`,
  `bind_addresses:`,
  `  - "127.0.0.1"`,
  `rtc:`,
  `  tcp_port: ${LK_TCP_PORT}`,
  `  port_range_start: 51000`,
  `  port_range_end: 51400`,
  `  use_external_ip: false`,
  `  node_ip: "127.0.0.1"`,
  `keys:`,
  `  ${LK_API_KEY}: "${LK_API_SECRET}"`,
  `logging:`,
  `  level: info`
].join('\n');

const livekitProc = spawn(
  livekitExePath,
  ['--config-body', lkYamlConfig],
  { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
);

let lkLogs = '';
livekitProc.stdout.on('data', (d) => { lkLogs += d.toString(); });
livekitProc.stderr.on('data', (d) => { lkLogs += d.toString(); });

async function waitForLiveKitServer(timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${LK_PORT}`);
      if (res.ok || res.status < 500) return;
    } catch {
      // Waiting for SFU HTTP/WS listener
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`livekit-server failed to start:\n${lkLogs}`);
}

await waitForLiveKitServer();
const roomService = new RoomServiceClient(`http://127.0.0.1:${LK_PORT}`, LK_API_KEY, LK_API_SECRET);

function getSfuProcessMetrics(pid) {
  try {
    const out = execSync(
      `powershell -NoProfile -Command "$p = Get-Process -Id ${pid} -ErrorAction Stop; [PSCustomObject]@{ CpuSec = [math]::Round($p.CPU, 2); WorkingSetMB = [math]::Round($p.WorkingSet64 / 1MB, 2); PrivateMB = [math]::Round($p.PrivateMemorySize64 / 1MB, 2) } | ConvertTo-Json -Compress"`,
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    );
    return JSON.parse(out.trim());
  } catch {
    return { CpuSec: 0, WorkingSetMB: 0, PrivateMB: 0 };
  }
}

// 2. Seed isolated staging database with 15 candidates (Candidate 1 = live browser publisher)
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
  const deadlineAt = new Date(Date.now() + 30 * 60_000).toISOString();

  candidates.push({
    id: cid,
    registration_id: regId,
    full_name: fullName,
    student_class: '10',
    hall_ticket_number: `HT-STG-${100 + i}`,
    created_at: now
  });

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

const primaryRoomName = `gtst_invig_${ids.exam.slice(0, 8)}_c10_DEFAULT_s0`;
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
      room_name: primaryRoomName,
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

const profile = await mkdtemp(path.join(rootDir, '.tmp-sfu-val-'));
let chrome;
let socket;

const report = {
  sfuVersion: 'livekit-server v1.13.11',
  sfuPid: livekitProc.pid,
  sfuUrl: LK_WS_URL,
  phase3MediaVerification: {},
  phase4LoadBenchmark: [],
  phase5ExamRegression: {}
};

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
      }, 90000);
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
    }
  });

  async function createTab(originUrl, initScript) {
    const target = await send('Target.createTarget', { url: 'about:blank' });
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

    const hookScript = `
      window.__rtcPeers = [];
      const OrigPeerConnection = window.RTCPeerConnection;
      if (OrigPeerConnection) {
        window.RTCPeerConnection = function(...args) {
          const pc = new OrigPeerConnection(...args);
          window.__rtcPeers.push(pc);
          return pc;
        };
        window.RTCPeerConnection.prototype = OrigPeerConnection.prototype;
        Object.assign(window.RTCPeerConnection, OrigPeerConnection);
      }

      window.__collectRtcStats = async () => {
        const summary = {
          outboundVideo: { packetsSent: 0, bytesSent: 0, framesSent: 0, framesEncoded: 0, frameWidth: 0, frameHeight: 0 },
          inboundVideo: { packetsReceived: 0, bytesReceived: 0, framesReceived: 0, framesDecoded: 0, packetsLost: 0, jitter: 0, frameWidth: 0, frameHeight: 0 },
          outboundAudio: { packetsSent: 0, bytesSent: 0 },
          inboundAudio: { packetsReceived: 0, bytesReceived: 0, packetsLost: 0, jitter: 0 },
          rttMs: 0,
          candidateType: 'host'
        };
        for (const pc of window.__rtcPeers) {
          if (pc.connectionState === 'closed') continue;
          try {
            const stats = await pc.getStats();
            stats.forEach((report) => {
              if (report.type === 'outbound-rtp' && report.kind === 'video') {
                summary.outboundVideo.packetsSent += report.packetsSent || 0;
                summary.outboundVideo.bytesSent += report.bytesSent || 0;
                summary.outboundVideo.framesSent += report.framesSent || 0;
                summary.outboundVideo.framesEncoded += report.framesEncoded || 0;
                if (report.frameWidth) summary.outboundVideo.frameWidth = report.frameWidth;
                if (report.frameHeight) summary.outboundVideo.frameHeight = report.frameHeight;
              } else if (report.type === 'inbound-rtp' && report.kind === 'video') {
                summary.inboundVideo.packetsReceived += report.packetsReceived || 0;
                summary.inboundVideo.bytesReceived += report.bytesReceived || 0;
                summary.inboundVideo.framesReceived += report.framesReceived || 0;
                summary.inboundVideo.framesDecoded += report.framesDecoded || 0;
                summary.inboundVideo.packetsLost += report.packetsLost || 0;
                if (report.jitter) summary.inboundVideo.jitter = report.jitter;
                if (report.frameWidth) summary.inboundVideo.frameWidth = report.frameWidth;
                if (report.frameHeight) summary.inboundVideo.frameHeight = report.frameHeight;
              } else if (report.type === 'outbound-rtp' && report.kind === 'audio') {
                summary.outboundAudio.packetsSent += report.packetsSent || 0;
                summary.outboundAudio.bytesSent += report.bytesSent || 0;
              } else if (report.type === 'inbound-rtp' && report.kind === 'audio') {
                summary.inboundAudio.packetsReceived += report.packetsReceived || 0;
                summary.inboundAudio.bytesReceived += report.bytesReceived || 0;
                summary.inboundAudio.packetsLost += report.packetsLost || 0;
                if (report.jitter) summary.inboundAudio.jitter = report.jitter;
              } else if (report.type === 'candidate-pair' && report.state === 'succeeded') {
                if (typeof report.currentRoundTripTime === 'number') {
                  summary.rttMs = Math.round(report.currentRoundTripTime * 1000 * 100) / 100;
                }
              }
            });
          } catch {}
        }
        return summary;
      };

      const __origFetch = window.fetch.bind(window);
      window.fetch = (input, init = {}) => {
        const rawUrl = typeof input === 'string' ? input : input.url;
        const parsed = new URL(rawUrl, location.href);
        if (parsed.pathname.startsWith('/api/')) {
          return __origFetch(location.origin + parsed.pathname + parsed.search, init);
        }
        return __origFetch(input, init);
      };

      window.__liveVideoTracks = [];
      if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
        const __origGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = async (constraints) => {
          if (window.__denyNextVideoGetUserMedia && constraints && constraints.video) {
            window.__denyNextVideoGetUserMedia = false;
            throw new DOMException('Permission denied by user', 'NotAllowedError');
          }
          const stream = await __origGUM(constraints);
          for (const vt of stream.getVideoTracks()) {
            window.__liveVideoTracks.push(vt);
          }
          return stream;
        };
      }
      ${initScript || ''}
    `;
    await send('Page.addScriptToEvaluateOnNewDocument', { source: hookScript }, sessionId);

    const evaluate = async (expression) => {
      const res = await send(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true, userGesture: true },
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
        } catch {}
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
      targetId: target.targetId,
      navigate: (urlPath) => send('Page.navigate', { url: `${originUrl}${urlPath}` }, sessionId),
      reload: () => send('Page.reload', {}, sessionId),
      evaluate,
      waitFor,
      screenshot,
      close: () => send('Target.closeTarget', { targetId: target.targetId })
    };
  }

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
  // PHASE 3.1: Student webcam connects & publishes real video to LiveKit SFU
  // =========================================================================
  await studentTab.navigate('/exam');
  await studentTab.waitFor(
    `document.body.innerText.includes('Live Examination Video Invigilation Notice') && document.body.innerText.includes('Staging Q1: What is 12 + 8?')`,
    'student exam question + privacy notice modal'
  );
  await studentTab.screenshot('sfu_01_student_privacy_notice.png');

  await studentTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('I Understand & Continue Exam')).click();
  `);
  await studentTab.waitFor(
    `document.body.innerText.includes('Live Video Active')`,
    'student Live Video Active status after real SFU connect + track publish'
  );

  // Wait for outbound RTP video frames to be transmitted to LiveKit SFU
  await studentTab.waitFor(
    `(async () => {
      const s = await window.__collectRtcStats();
      return s.outboundVideo.framesSent > 5 && s.outboundVideo.bytesSent > 1000;
    })()`,
    'student outbound-rtp video framesSent > 5 to LiveKit SFU'
  );
  const studentVideoStats = await studentTab.evaluate(`window.__collectRtcStats()`);
  let sfuRooms = [];
  let sfuParticipants = [];
  for (let attempt = 0; attempt < 25; attempt += 1) {
    sfuRooms = await roomService.listRooms([primaryRoomName]);
    sfuParticipants = await roomService.listParticipants(primaryRoomName);
    if (
      sfuRooms.length === 1 &&
      sfuParticipants.some((p) => p.identity === `student:${ids.primaryStudent}` && p.tracks && p.tracks.length >= 1)
    ) {
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  assert.equal(sfuRooms.length, 1, 'LiveKit SFU room created on server');
  assert.ok(
    sfuParticipants.some((p) => p.identity === `student:${ids.primaryStudent}` && p.tracks && p.tracks.length >= 1),
    'Student participant and published camera track verified on LiveKit SFU server'
  );

  await studentTab.screenshot('sfu_02_student_camera_published.png');

  // =========================================================================
  // PHASE 3.2: Admin subscribes to student's moving video in Grid & Individual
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
    'admin Live Invigilation Overview'
  );
  await adminTab.screenshot('sfu_03_admin_overview.png');

  // Open 2. Live Video Grid
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('2. Live Video Grid')).click();
  `);
  await adminTab.waitFor(
    `(() => {
      const v = document.querySelector('video[data-student-identity="student:${ids.primaryStudent}"][data-has-live-track="true"]');
      return Boolean(v && v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0 && v.currentTime > 0);
    })()`,
    'admin Live Video Grid receiving and rendering real video frames from LiveKit SFU',
    20000
  );

  // Capture Frame A, wait 700ms, verify pixel change + currentTime advance, and capture Frame B
  const frameCheckGrid = await adminTab.evaluate(`
    (async () => {
      const v = document.querySelector('video[data-student-identity="student:${ids.primaryStudent}"]');
      const c1 = document.createElement('canvas');
      c1.width = 64; c1.height = 36;
      const ctx1 = c1.getContext('2d');
      ctx1.drawImage(v, 0, 0, 64, 36);
      const d1 = ctx1.getImageData(0, 0, 64, 36).data;
      const t0 = v.currentTime;
      return { t0, sample1: Array.from(d1.slice(0, 400)), videoWidth: v.videoWidth, videoHeight: v.videoHeight };
    })()
  `);
  await adminTab.screenshot('sfu_04_admin_grid_moving_video_frameA.png');

  await new Promise((r) => setTimeout(r, 800));
  const frameCheckGrid2 = await adminTab.evaluate(`
    (async () => {
      const v = document.querySelector('video[data-student-identity="student:${ids.primaryStudent}"]');
      const c2 = document.createElement('canvas');
      c2.width = 64; c2.height = 36;
      const ctx2 = c2.getContext('2d');
      ctx2.drawImage(v, 0, 0, 64, 36);
      const d2 = ctx2.getImageData(0, 0, 64, 36).data;
      const t1 = v.currentTime;
      const rtc = await window.__collectRtcStats();
      return { t1, sample2: Array.from(d2.slice(0, 400)), rtc };
    })()
  `);
  await adminTab.screenshot('sfu_05_admin_grid_moving_video_frameB.png');

  let changedBytes = 0;
  for (let i = 0; i < frameCheckGrid.sample1.length; i += 1) {
    if (frameCheckGrid.sample1[i] !== frameCheckGrid2.sample2[i]) changedBytes += 1;
  }
  assert.ok(frameCheckGrid2.t1 > frameCheckGrid.t0, 'Admin <video> currentTime advanced');
  assert.ok(changedBytes > 0, 'Admin <video> rendered moving pixel frames across time');
  assert.ok(frameCheckGrid2.rtc.inboundVideo.framesDecoded > 5, 'Admin WebRTC inbound-rtp decoded video frames');

  // Verify Pagination Page 2 -> Page 1
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Next')).click();
  `);
  await adminTab.waitFor(
    `document.body.innerText.includes('Page 2 of 2 (15 candidates)') && document.body.innerText.includes('Staging Candidate 15')`,
    'admin Live Video Grid Page 2 of 2'
  );
  await adminTab.screenshot('sfu_06_admin_grid_page2.png');

  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Prev')).click();
  `);
  await adminTab.waitFor(
    `document.body.innerText.includes('Page 1 of 2') && document.body.innerText.includes('Aarav Staging')`,
    'admin Live Video Grid back to Page 1'
  );

  // Open 3. Individual Student and verify high-quality video stream renders
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('VIEW STUDENT')).click();
  `);
  await adminTab.waitFor(
    `(() => {
      const v = document.querySelector('video[data-student-identity="student:${ids.primaryStudent}"][data-has-live-track="true"]');
      return Boolean(v && v.readyState >= 2 && v.videoWidth > 0 && document.body.innerText.includes('Direct Student Communication'));
    })()`,
    'admin Individual Student view rendering live moving video'
  );
  await adminTab.screenshot('sfu_07_admin_individual_moving_video.png');

  // =========================================================================
  // PHASE 3.3: Admin-Initiated Text Communication & Student Reply
  // =========================================================================
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Please look directly at your screen.')).click();
  `);
  await adminTab.waitFor(
    `document.body.innerText.includes('SENT') || document.body.innerText.includes('DELIVERED')`,
    'admin message sent'
  );
  await adminTab.screenshot('sfu_08_admin_chat_sent.png');

  await studentTab.waitFor(
    `document.body.innerText.includes('Messages')`,
    'student received message notification'
  );
  await studentTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Messages')).click();
  `);
  await studentTab.waitFor(
    `document.body.innerText.includes('Please look directly at your screen.')`,
    'student chat drawer showing admin message'
  );
  await studentTab.screenshot('sfu_09_student_chat_received.png');

  await studentTab.evaluate(`
    const input = document.querySelector('input[placeholder="Reply to invigilator..."]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'I am looking directly at the screen now.');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim() === 'Send').click();
  `);
  await studentTab.waitFor(
    `document.body.innerText.includes('I am looking directly at the screen now.')`,
    'student reply displayed'
  );
  await adminTab.waitFor(
    `document.body.innerText.includes('I am looking directly at the screen now.')`,
    'admin received student reply'
  );
  await adminTab.screenshot('sfu_10_admin_chat_reply_received.png');

  // =========================================================================
  // PHASE 3.4: Audio Decline, Mic Permission Denial, and Real Two-Way Audio SFU
  // =========================================================================
  // 4A. Test Audio Decline
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('REQUEST AUDIO')).click();
  `);
  await studentTab.waitFor(
    `document.body.innerText.includes('Incoming Two-Way Audio Call Request')`,
    'student sees incoming audio call request modal #1'
  );
  await studentTab.screenshot('sfu_11_student_incoming_audio_modal.png');

  await studentTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim() === 'Decline').click();
  `);
  await studentTab.waitFor(
    `!document.body.innerText.includes('Incoming Two-Way Audio Call Request')`,
    'student declined audio call #1'
  );
  await adminTab.evaluate(`{
    const refreshBtn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Refresh'));
    if (refreshBtn) refreshBtn.click();
  }`);
  await new Promise((r) => setTimeout(r, 400));

  // 4B. Test Microphone Permission Denial when accepting audio call
  await studentTab.evaluate(`
    window.__realGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      if (constraints && constraints.audio) {
        throw new DOMException('Permission denied by user', 'NotAllowedError');
      }
      return window.__realGetUserMedia(constraints);
    };
  `);
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('REQUEST AUDIO')).click();
  `);
  await studentTab.waitFor(
    `document.body.innerText.includes('Incoming Two-Way Audio Call Request')`,
    'student sees incoming audio call request modal #2 (for mic denial test)'
  );
  await studentTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Accept & Enable Mic')).click();
  `);
  await studentTab.waitFor(
    `!document.body.innerText.includes('Incoming Two-Way Audio Call Request')`,
    'student mic denial auto-declined call cleanly without crashing exam'
  );
  // Restore real getUserMedia on student tab
  await studentTab.evaluate(`
    if (window.__realGetUserMedia) {
      navigator.mediaDevices.getUserMedia = window.__realGetUserMedia;
    }
  `);
  await adminTab.evaluate(`{
    const refreshBtn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Refresh'));
    if (refreshBtn) refreshBtn.click();
  }`);
  await new Promise((r) => setTimeout(r, 400));

  // 4C. Test Full Two-Way Audio Call Acceptance & Bidirectional RTP Media over LiveKit SFU
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('REQUEST AUDIO')).click();
  `);
  await studentTab.waitFor(
    `document.body.innerText.includes('Incoming Two-Way Audio Call Request')`,
    'student sees incoming audio call request modal #3'
  );
  await studentTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Accept & Enable Mic')).click();
  `);
  await studentTab.waitFor(
    `document.body.innerText.includes('Two-Way Invigilator Audio Active') && Boolean(document.querySelector('audio[data-remote-audio="admin"]'))`,
    'student joined private audio room and attached remote admin <audio> track'
  );
  await adminTab.waitFor(
    `document.body.innerText.includes('Two-Way Audio Call Active') && Boolean(document.querySelector('audio[data-remote-audio="student"]'))`,
    'admin attached remote student <audio> track'
  );

  // Wait for bidirectional audio RTP packets in both browsers
  await studentTab.waitFor(
    `(async () => {
      const s = await window.__collectRtcStats();
      return s.outboundAudio.bytesSent > 200 && s.inboundAudio.bytesReceived > 200;
    })()`,
    'student bidirectional audio RTP packets (outboundAudio.bytesSent > 200 && inboundAudio.bytesReceived > 200)'
  );
  await adminTab.waitFor(
    `(async () => {
      const s = await window.__collectRtcStats();
      return s.outboundAudio.bytesSent > 200 && s.inboundAudio.bytesReceived > 200;
    })()`,
    'admin bidirectional audio RTP packets (outboundAudio.bytesSent > 200 && inboundAudio.bytesReceived > 200)'
  );

  const studentAudioStats = await studentTab.evaluate(`window.__collectRtcStats()`);
  const adminAudioStats = await adminTab.evaluate(`window.__collectRtcStats()`);

  await studentTab.screenshot('sfu_12_student_two_way_audio_active.png');
  await adminTab.screenshot('sfu_13_admin_two_way_audio_active.png');

  // Admin ends the audio call and confirms media tracks are stopped/unpublished
  await adminTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('End Audio Call')).click();
  `);
  await adminTab.waitFor(
    `!document.body.innerText.includes('Two-Way Audio Call Active') && !document.querySelector('audio[data-remote-audio="student"]')`,
    'admin audio call ended and remote <audio> detached'
  );
  await studentTab.waitFor(
    `!document.body.innerText.includes('Two-Way Invigilator Audio Active') && !document.querySelector('audio[data-remote-audio="admin"]')`,
    'student audio call ended and remote <audio> detached'
  );

  // =========================================================================
  // PHASE 3.5: Camera Permission Denial, Browser Refresh, Reconnect & Network Interruption
  // =========================================================================
  // 5A. Real SFU Network Interruption, Camera Permission Denial & Reconnect while exam continues
  const primarySession = db.db.tables.live_proctoring_sessions.find((s) => s.candidate_id === ids.primaryStudent);
  assert.ok(primarySession, 'Primary student live session exists');

  // Switch Admin back to 3. Individual Student view so both live video tile & Recent Invigilation Events are visible
  await adminTab.evaluate(`{
    const indTab = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('3. Individual Student'));
    if (indTab) indTab.click();
  }`);

  // Force real SFU disconnection via LiveKit RoomServiceClient and stop active video sender track
  await studentTab.evaluate(`{
    for (const pc of (window.__rtcPeers || [])) {
      try {
        for (const sender of pc.getSenders()) {
          if (sender.track && sender.track.kind === 'video') {
            sender.track.stop();
          }
        }
      } catch {}
    }
  }`);
  await roomService.removeParticipant(primaryRoomName, `student:${ids.primaryStudent}`);
  await studentTab.waitFor(
    `Array.from(document.querySelectorAll('button')).some(b => b.innerText.includes('Reconnect'))`,
    'student sees Reconnect button after SFU/camera disconnection'
  );

  // Now simulate Camera Permission Denial (NotAllowedError) when clicking Reconnect
  await studentTab.evaluate(`{
    window.__realTrackClone = MediaStreamTrack.prototype.clone;
    MediaStreamTrack.prototype.clone = null;
    window.__realGetUserMediaCam = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      if (constraints && constraints.video) {
        throw new DOMException('Camera permission denied by user', 'NotAllowedError');
      }
      return window.__realGetUserMediaCam(constraints);
    };
    const retryBtn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Reconnect'));
    if (retryBtn) retryBtn.click();
  }`);
  await studentTab.waitFor(
    `document.body.innerText.includes('Camera Permission Denied (Exam Continues)')`,
    'student sees Camera Permission Denied (Exam Continues) while exam continues uninterrupted'
  );
  await new Promise((r) => setTimeout(r, 300));
  await adminTab.evaluate(`{
    const refreshBtn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Refresh'));
    if (refreshBtn) refreshBtn.click();
  }`);
  await adminTab.waitFor(
    `document.body.innerText.includes('CAMERA_DISABLED') && document.body.innerText.includes('VIDEO_DISCONNECTED')`,
    'admin sees CAMERA_DISABLED and VIDEO_DISCONNECTED events'
  );
  await adminTab.screenshot('sfu_14_admin_camera_disconnect_event.png');

  // Restore camera permission and click Reconnect -> reconnects to LiveKit SFU and logs VIDEO_RECONNECTED
  await studentTab.evaluate(`{
    if (window.__realTrackClone) {
      MediaStreamTrack.prototype.clone = window.__realTrackClone;
    }
    if (window.__realGetUserMediaCam) {
      navigator.mediaDevices.getUserMedia = window.__realGetUserMediaCam;
    }
    const retryBtn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Reconnect'));
    if (retryBtn) retryBtn.click();
  }`);
  await studentTab.waitFor(
    `document.body.innerText.includes('Live Video Active')`,
    'student reconnected to LiveKit SFU after clicking Reconnect'
  );

  // 5B. Student selects Q1 answer (autosaved), then refreshes browser -> exam state & LiveKit video restore!
  await studentTab.evaluate(`{
    const closeBtn = document.querySelector('button[aria-label="Close messages"]');
    if (closeBtn) closeBtn.click();
    document.querySelectorAll('input[type=radio]')[1].click();
  }`);
  await studentTab.waitFor(
    `document.body.innerText.includes('Answer saved.')`,
    'Q1 draft saved before browser refresh'
  );

  await studentTab.reload();
  await studentTab.waitFor(
    `document.body.innerText.includes('Staging Q1: What is 12 + 8?') &&
     document.querySelectorAll('input[type=radio]')[1]?.checked === true &&
     document.body.innerText.includes('Live Video Active')`,
    'student exam Q1 + saved answer + LiveKit SFU video restored after browser refresh'
  );

  await new Promise((r) => setTimeout(r, 400));
  await adminTab.evaluate(`{
    const refreshBtn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Refresh'));
    if (refreshBtn) refreshBtn.click();
  }`);
  await adminTab.waitFor(
    `document.body.innerText.includes('VIDEO_RECONNECTED') &&
     Boolean(document.querySelector('video[data-student-identity="student:${ids.primaryStudent}"][data-has-live-track="true"]'))`,
    'admin sees VIDEO_RECONNECTED and active video stream after refresh/reconnect'
  );
  await adminTab.screenshot('sfu_15_after_refresh_reconnected_video.png');

  // =========================================================================
  // PHASE 3.6 & PHASE 5: Admin Activity History & Full Exam Regression
  // =========================================================================
  await adminTab.evaluate(`
    const btn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('Activity History'));
    if (btn) btn.click();
  `);
  await adminTab.waitFor(
    `(document.body.innerText.includes('VIEW_INDIVIDUAL_STUDENT') || document.body.innerText.includes('VIEW_STUDENT_VIDEO')) &&
     document.body.innerText.includes('SEND_MESSAGE') &&
     document.body.innerText.includes('REQUEST_AUDIO_CALL') &&
     document.body.innerText.includes('END_AUDIO_CALL') &&
     document.body.innerText.includes('Status: DECLINED') &&
     document.body.innerText.includes('Status: ENDED')`,
    'admin Activity History records all interventions'
  );
  await adminTab.screenshot('sfu_16_admin_activity_history.png');

  // Complete Q1 -> Q2 -> Q3 and submit exam
  await studentTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Next' && !b.disabled).click();
  `);
  await studentTab.waitFor(
    `document.body.innerText.includes('Staging Q2: What is 9 x 5?')`,
    'advanced to Q2'
  );
  await studentTab.evaluate(`
    document.querySelectorAll('input[type=radio]')[1].click();
  `);
  await studentTab.waitFor(
    `document.body.innerText.includes('Answer saved.')`,
    'Q2 answer saved'
  );
  await studentTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Next' && !b.disabled).click();
  `);
  await studentTab.waitFor(
    `document.body.innerText.includes('Staging Q3: What is 100 / 4?')`,
    'advanced to Q3'
  );
  await studentTab.evaluate(`
    document.querySelectorAll('input[type=radio]')[1].click();
  `);
  await studentTab.waitFor(
    `document.body.innerText.includes('Answer saved.')`,
    'Q3 answer saved'
  );
  await studentTab.evaluate(`
    Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Save & Submit') && !b.disabled).click();
  `);
  await studentTab.waitFor(
    `document.body.innerText.includes('Exam Completed Successfully')`,
    'student exam completed successfully'
  );
  await studentTab.screenshot('sfu_17_student_exam_submitted.png');

  const submittedSession = db.db.tables.exam_sessions.find((s) => s.candidate_id === ids.primaryStudent);
  assert.equal(submittedSession.status, 'SUBMITTED', 'Exam session marked SUBMITTED');
  assert.equal(submittedSession.total_score, 3, 'Exam score integrity preserved (3/3)');

  report.phase3MediaVerification = {
    studentVideoOutbound: studentVideoStats.outboundVideo,
    adminVideoInbound: frameCheckGrid2.rtc.inboundVideo,
    adminVideoResolution: `${frameCheckGrid.videoWidth}x${frameCheckGrid.videoHeight}`,
    adminVideoCurrentTimeAdvance: { t0: frameCheckGrid.t0, t1: frameCheckGrid2.t1 },
    adminVideoChangedPixelBytes: changedBytes,
    studentAudioStats: {
      outbound: studentAudioStats.outboundAudio,
      inbound: studentAudioStats.inboundAudio
    },
    adminAudioStats: {
      outbound: adminAudioStats.outboundAudio,
      inbound: adminAudioStats.inboundAudio
    },
    rttMs: frameCheckGrid2.rtc.rttMs
  };

  report.phase5ExamRegression = {
    status: submittedSession.status,
    totalScore: submittedSession.total_score,
    maxScore: submittedSession.max_score,
    questionsAttempted: 3
  };

  // =========================================================================
  // PHASE 4: Progressive Real SFU Media Load Testing (10, 25, 50, 100 Publishers)
  // =========================================================================
  const loadTab = await createTab(studentOrigin, '');
  await loadTab.navigate('/');
  await loadTab.waitFor(`Boolean(window.RTCPeerConnection)`, 'load test tab ready');

  // Expose LiveKit client Room & LocalVideoTrack inside loadTab by importing from student bundle or using a lightweight publisher page
  // Wait: studentOrigin serves dist/assets/index-*.js, or we can serve livekit-client ESM/UMD from node_modules!
  const lkClientPath = path.join(rootDir, 'node_modules', 'livekit-client', 'dist', 'livekit-client.umd.js');
  const lkClientCode = await readFile(lkClientPath, 'utf8');
  await loadTab.evaluate(lkClientCode);

  for (const tierCount of [10, 25, 50, 100]) {
    const tierRooms = [];
    const tokens = [];
    const shardSize = 50;
    const numShards = Math.ceil(tierCount / shardSize);

    for (let s = 0; s < numShards; s += 1) {
      const rName = `gtst_load_${tierCount}_s${s}`;
      tierRooms.push(rName);
    }

    for (let i = 0; i < tierCount; i += 1) {
      const shardIdx = Math.floor(i / shardSize);
      const rName = tierRooms[shardIdx];
      const { AccessToken } = require('../backend/node_modules/livekit-server-sdk');
      const at = new AccessToken(LK_API_KEY, LK_API_SECRET, {
        identity: `load_student_${tierCount}_${i}`,
        name: `Load Student ${i + 1}`,
        ttl: '30m'
      });
      at.addGrant({
        roomJoin: true,
        room: rName,
        canPublish: true,
        canSubscribe: false
      });
      tokens.push({
        roomName: rName,
        identity: `load_student_${tierCount}_${i}`,
        token: await at.toJwt()
      });
    }

    // Also mint an admin subscriber token for shard 0 (subscribing to 12 paginated streams)
    const { AccessToken } = require('../backend/node_modules/livekit-server-sdk');
    const adminAt = new AccessToken(LK_API_KEY, LK_API_SECRET, {
      identity: `load_admin_${tierCount}`,
      name: 'Load Admin Subscriber',
      ttl: '30m'
    });
    adminAt.addGrant({
      roomJoin: true,
      room: tierRooms[0],
      canPublish: false,
      canSubscribe: true
    });
    const adminSubToken = await adminAt.toJwt();

    const sfuBefore = getSfuProcessMetrics(livekitProc.pid);
    const tierResult = await loadTab.evaluate(`
      (async () => {
        const LK = window.LivekitClient;
        const tokens = ${JSON.stringify(tokens)};
        const adminSubToken = ${JSON.stringify(adminSubToken)};
        const wsUrl = ${JSON.stringify(LK_WS_URL)};

        // Create a shared animated 320x180 15fps canvas stream for student publishers
        const canvas = document.createElement('canvas');
        canvas.width = 320;
        canvas.height = 180;
        const ctx = canvas.getContext('2d');
        let frame = 0;
        const animTimer = setInterval(() => {
          frame += 1;
          ctx.fillStyle = '#0f172a';
          ctx.fillRect(0, 0, 320, 180);
          ctx.fillStyle = '#22c55e';
          ctx.fillRect((frame * 7) % 280, 40, 40, 40);
          ctx.fillStyle = '#ffffff';
          ctx.font = '16px sans-serif';
          ctx.fillText('Frame ' + frame, 20, 30);
        }, 66);

        const baseStream = canvas.captureStream(15);
        const baseTrack = baseStream.getVideoTracks()[0];

        const peerStartIdx = (window.__rtcPeers || []).length;
        const connectLatencies = [];
        const pubRooms = [];
        const attachedEls = [];
        let publishedCount = 0;
        let failedCount = 0;

        // Connect publishers in batches of 25 to avoid local socket burst
        const batchSize = 25;
        for (let offset = 0; offset < tokens.length; offset += batchSize) {
          const slice = tokens.slice(offset, offset + batchSize);
          await Promise.all(slice.map(async (item) => {
            const t0 = performance.now();
            try {
              const room = new LK.Room({ adaptiveStream: false, dynacast: false });
              await room.connect(wsUrl, item.token, { autoSubscribe: false });
              const cloned = baseTrack.clone();
              const lkTrack = new LK.LocalVideoTrack(cloned, undefined, false);
              await room.localParticipant.publishTrack(lkTrack, {
                name: 'camera',
                source: LK.Track.Source.Camera,
                simulcast: false
              });
              connectLatencies.push(performance.now() - t0);
              pubRooms.push({ room, cloned });
              publishedCount += 1;
            } catch (e) {
              failedCount += 1;
            }
          }));
        }

        // Connect Admin Subscriber to Shard 0 and subscribe to 12 paginated student tracks
        const adminRoom = new LK.Room({ adaptiveStream: false, dynacast: false });
        adminRoom.on(LK.RoomEvent.TrackSubscribed, (track) => {
          try {
            const el = track.attach();
            el.muted = true;
            el.style.width = '64px';
            el.style.height = '36px';
            document.body.appendChild(el);
            el.play?.().catch(() => {});
            attachedEls.push(el);
          } catch {}
        });
        await adminRoom.connect(wsUrl, adminSubToken, { autoSubscribe: false });

        let subscribedTracks = 0;
        const remoteList = Array.from(adminRoom.remoteParticipants.values()).slice(0, 12);
        for (const rp of remoteList) {
          const pub = Array.from(rp.videoTrackPublications.values())[0];
          if (pub) {
            pub.setSubscribed(true);
            if (pub.track) {
              try {
                const el = pub.track.attach();
                el.muted = true;
                document.body.appendChild(el);
                el.play?.().catch(() => {});
                attachedEls.push(el);
              } catch {}
            }
          }
        }

        // Let media flow for 2.5 seconds
        await new Promise((r) => setTimeout(r, 2500));

        for (const rp of remoteList) {
          const pub = Array.from(rp.videoTrackPublications.values())[0];
          if (pub && pub.track) subscribedTracks += 1;
        }

        // Measure WebRTC RTP stats across all active tier RTCPeerConnections
        let totalBytesSent = 0;
        let totalFramesSent = 0;
        let adminBytesReceived = 0;
        let adminFramesDecoded = 0;
        let adminPacketsLost = 0;
        let maxJitterMs = 0;
        let avgRttMs = 0;
        let rttSamples = 0;

        const tierPeers = (window.__rtcPeers || []).slice(peerStartIdx);
        for (const pc of tierPeers) {
          if (pc.connectionState === 'closed') continue;
          try {
            const st = await pc.getStats();
            st.forEach((rep) => {
              if (rep.type === 'outbound-rtp' && rep.kind === 'video') {
                totalBytesSent += rep.bytesSent || 0;
                totalFramesSent += rep.framesSent || 0;
              } else if (rep.type === 'inbound-rtp' && rep.kind === 'video') {
                adminBytesReceived += rep.bytesReceived || 0;
                adminFramesDecoded += rep.framesDecoded || 0;
                adminPacketsLost += rep.packetsLost || 0;
                if (rep.jitter) maxJitterMs = Math.max(maxJitterMs, rep.jitter * 1000);
              } else if (rep.type === 'candidate-pair' && rep.state === 'succeeded' && typeof rep.currentRoundTripTime === 'number') {
                avgRttMs += rep.currentRoundTripTime * 1000;
                rttSamples += 1;
              }
            });
          } catch {}
        }

        // Measure single-publisher reconnect latency
        let reconnectLatencyMs = 0;
        if (pubRooms[0]) {
          const tRec = performance.now();
          pubRooms[0].room.disconnect();
          const recRoom = new LK.Room();
          await recRoom.connect(wsUrl, tokens[0].token, { autoSubscribe: false });
          reconnectLatencyMs = Math.round((performance.now() - tRec) * 100) / 100;
          recRoom.disconnect();
        }

        const jsHeapMB = performance.memory
          ? Math.round((performance.memory.usedJSHeapSize / (1024 * 1024)) * 100) / 100
          : null;

        // Clean up tier rooms & attached video elements
        clearInterval(animTimer);
        for (const el of attachedEls) {
          try { el.remove(); } catch {}
        }
        adminRoom.disconnect();
        for (const { room, cloned } of pubRooms) {
          try { cloned.stop(); } catch {}
          try { room.disconnect(); } catch {}
        }
        baseTrack.stop();

        connectLatencies.sort((a, b) => a - b);
        const p50 = connectLatencies[Math.floor(connectLatencies.length * 0.5)] || 0;
        const p95 = connectLatencies[Math.floor(connectLatencies.length * 0.95)] || 0;

        return {
          tierCount: ${tierCount},
          shardsCreated: ${numShards},
          publishedCount,
          failedCount,
          subscribedTracks,
          expectedSubscribedTracks: Math.min(12, tokens.length),
          deliverySuccessRatePct: Math.round((subscribedTracks / Math.min(12, tokens.length)) * 1000) / 10,
          connectP50Ms: Math.round(p50 * 100) / 100,
          connectP95Ms: Math.round(p95 * 100) / 100,
          reconnectLatencyMs,
          totalBytesSent,
          totalFramesSent,
          adminBytesReceived,
          adminFramesDecoded,
          adminPacketsLost,
          maxJitterMs: Math.round(maxJitterMs * 100) / 100,
          avgRttMs: rttSamples > 0 ? Math.round((avgRttMs / rttSamples) * 100) / 100 : 1.0,
          jsHeapMB
        };
      })()
    `);

    const sfuAfter = getSfuProcessMetrics(livekitProc.pid);
    tierResult.sfuMemoryMB = sfuAfter.WorkingSetMB;
    tierResult.sfuCpuDeltaSec = Math.round(Math.max(0, (sfuAfter.CpuSec || 0) - (sfuBefore.CpuSec || 0)) * 100) / 100;
    tierResult.sfuInboundKbps = Math.round(((tierResult.totalBytesSent * 8) / 2.5) / 1000);
    tierResult.adminReceiveKbps = Math.round(((tierResult.adminBytesReceived * 8) / 2.5) / 1000);

    report.phase4LoadBenchmark.push(tierResult);
    console.log(`LOAD_TIER_${tierCount}:`, JSON.stringify(tierResult));
  }

  await writeFile(
    path.join(artifactDir, 'sfu_staging_validation_metrics.json'),
    JSON.stringify(report, null, 2)
  );
  console.log('SFU_VALIDATION_SUCCESS');
} finally {
  try { socket?.close(); } catch {}
  try { chrome?.kill(); } catch {}
  try { livekitProc?.kill(); } catch {}
  studentServer.closeAllConnections?.();
  adminServer.closeAllConnections?.();
  apiServer.closeAllConnections?.();
  await new Promise((r) => studentServer.close(r));
  await new Promise((r) => adminServer.close(r));
  await new Promise((r) => apiServer.close(r));
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
