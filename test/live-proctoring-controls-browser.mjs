// Headless Chromium verification for Phase B Admin Proctoring Controls UI
// (Risk filters, Security Alerts & Policy sub-view, Intervention Confirmation Modal)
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

const recordedPauseCalls = [];
const fixtureStudents = [
  {
    candidateId: 'cand-1',
    registrationId: 'REG-PB-01',
    hallTicketNumber: 'HT-8001',
    fullName: 'Aarav Sharma',
    studentClass: '10',
    slotKey: 'DEFAULT',
    slotLabel: 'Default Slot',
    examId: 'ex-1',
    examName: 'GTST Phase B',
    examStatus: 'IN_PROGRESS',
    presenceStage: 'IN_EXAM',
    examSessionId: 'es-1',
    riskScore: 68,
    riskLevel: 'HIGH',
    openRiskAlerts: 1,
    warningCount: 4,
    pendingAlerts: 2,
    liveSessionId: 'ls-1',
    roomName: 'gtst_invig_ex1_c10_DEFAULT_s0',
    livekitIdentity: 'student:cand-1',
    connectionStatus: 'CONNECTED',
    rawConnectionStatus: 'CONNECTED',
    cameraStatus: 'ACTIVE',
    screenShareStatus: 'ACTIVE',
    screenSharePermission: 'GRANTED',
    screenShareInterruptions: 0,
    connectionQuality: 'GOOD',
    deviceInfo: { deviceType: 'desktop', platform: 'Win32', mobile: false },
    browserInfo: { name: 'Chrome', os: 'Windows', screenShareSupported: true },
    micPermissionStatus: 'PROMPT',
    lastHeartbeatAt: new Date().toISOString(),
    activeCall: null
  },
  {
    candidateId: 'cand-2',
    registrationId: 'REG-PB-02',
    hallTicketNumber: 'HT-8002',
    fullName: 'Neha Singh',
    studentClass: '10',
    slotKey: 'DEFAULT',
    slotLabel: 'Default Slot',
    examId: 'ex-1',
    examName: 'GTST Phase B',
    examStatus: 'IN_PROGRESS',
    presenceStage: 'IN_EXAM',
    examSessionId: 'es-2',
    riskScore: 0,
    riskLevel: 'LOW',
    openRiskAlerts: 0,
    warningCount: 0,
    pendingAlerts: 0,
    liveSessionId: 'ls-2',
    roomName: 'gtst_invig_ex1_c10_DEFAULT_s0',
    livekitIdentity: 'student:cand-2',
    connectionStatus: 'CONNECTED',
    rawConnectionStatus: 'CONNECTED',
    cameraStatus: 'ACTIVE',
    screenShareStatus: 'UNAVAILABLE',
    screenSharePermission: 'UNAVAILABLE',
    screenShareInterruptions: 0,
    connectionQuality: 'GOOD',
    deviceInfo: { deviceType: 'mobile', platform: 'Android', mobile: true },
    browserInfo: { name: 'Chrome', os: 'Android', screenShareSupported: false },
    micPermissionStatus: 'PROMPT',
    lastHeartbeatAt: new Date().toISOString(),
    activeCall: null
  }
];

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      let data = {};
      if (url.pathname === '/api/admin/auth/me') {
        data = { admin: { id: 'admin-1', full_name: 'Proctor', name: 'Proctor', email: 'proctor@gtst.invalid', role: 'admin' } };
      } else if (url.pathname === '/api/live-invigilation/config') {
        data = { success: true, enabled: true, configured: true };
      } else if (url.pathname === '/api/live-invigilation/exams') {
        data = { success: true, exams: [{ id: 'ex-1', examCode: 'GTST', examName: 'GTST Phase B', status: 'ACTIVE', classes: ['10'] }] };
      } else if (url.pathname === '/api/live-invigilation/dashboard/stats') {
        data = { success: true, stats: { totalEligible: 2, videoConnected: 2, cameraDisconnected: 0, currentlyWriting: 2, submitted: 0, pendingActivityAlerts: 1, activeAudioCalls: 0, screenSharingActive: 1, screenSharingUnavailable: 1, screenShareInterrupted: 0 } };
      } else if (url.pathname === '/api/live-invigilation/students') {
        const risk = url.searchParams.get('riskFilter') || 'all';
        const filtered = fixtureStudents.filter((s) => (risk === 'HIGH_RISK' ? s.riskLevel === 'HIGH' : true));
        data = { success: true, students: filtered, total: filtered.length, page: 1, limit: 12 };
      } else if (url.pathname === '/api/live-invigilation/sessions/admin-token') {
        data = { success: true, tokens: [] };
      } else if (url.pathname === '/api/admin/proctoring/alerts') {
        data = {
          success: true,
          alerts: [
            {
              id: 'al-1',
              alert_type: 'HIGH_RISK_SCORE',
              severity: 'HIGH',
              risk_score: 68,
              title: 'Cumulative risk score reached 68 (HIGH)',
              description: 'Triggered by FULLSCREEN_EXIT',
              status: 'OPEN',
              created_at: new Date().toISOString(),
              exam_candidates: { full_name: 'Aarav Sharma', registration_id: 'REG-PB-01' }
            }
          ]
        };
      } else if (url.pathname === '/api/admin/proctoring/actions') {
        data = { success: true, actions: [] };
      } else if (url.pathname === '/api/admin/proctoring/evidence') {
        data = { success: true, evidence: [] };
      } else if (url.pathname === '/api/admin/proctoring/policies') {
        data = {
          success: true,
          policy: { warnThreshold: 30, highRiskThreshold: 60, criticalThreshold: 100, autoAlertEnabled: true, eventWeights: { TAB_HIDDEN: 10, FULLSCREEN_EXIT: 12 } }
        };
      } else if (url.pathname === '/api/admin/proctoring/sessions/es-1/pause') {
        const body = await readBody(req);
        recordedPauseCalls.push(body);
        fixtureStudents[0].examStatus = 'PAUSED';
        data = { success: true, session: { id: 'es-1', status: 'PAUSED' } };
      } else {
        data = { success: true, students: [], exams: [], events: [], messages: [], sessions: [], summaries: [] };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
      return;
    }

    let pathname = decodeURIComponent(url.pathname);
    if (pathname === '/admin') pathname = '/';
    else if (pathname.startsWith('/admin/')) pathname = pathname.slice('/admin'.length);
    const relative = pathname.replace(/^\/+/, '');
    const candidate = path.resolve(root, 'dist', relative);
    if (!candidate.startsWith(path.join(root, 'dist') + path.sep) && candidate !== path.join(root, 'dist')) {
      res.writeHead(403);
      res.end();
      return;
    }
    const file = path.extname(candidate) ? candidate : path.join(root, 'dist', 'index.html');
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
    const payload = await readFile(file);
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
    res.end(payload);
  } catch {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const profile = await mkdtemp(path.join(os.tmpdir(), 'gtst-phaseb-browser-'));
let chrome;
let socket;
const exceptions = [];
let stderr = '';

try {
  chrome = spawn(
    chromePath,
    ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
  );
  const debugUrl = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Chromium timeout')), 15000);
    chrome.stderr.on('data', (c) => {
      stderr += c;
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(t);
        resolve(m[1]);
      }
    });
  });
  socket = new WebSocket(debugUrl);
  await new Promise((resolve) => socket.addEventListener('open', resolve, { once: true }));
  let nextId = 0;
  const pending = new Map();
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      const t = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);
      pending.set(id, { resolve, reject, timeout: t });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  socket.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id) {
      const op = pending.get(m.id);
      if (!op) return;
      clearTimeout(op.timeout);
      pending.delete(m.id);
      if (m.error) op.reject(new Error(m.error.message));
      else op.resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      exceptions.push(m.params.exceptionDetails.text + ': ' + (m.params.exceptionDetails.exception?.description || ''));
    } else if (m.method === 'Fetch.requestPaused') {
      const u = m.params.request.url;
      const act = u.startsWith(origin) || u.startsWith('data:') ? 'Fetch.continueRequest' : 'Fetch.failRequest';
      void send(act, { requestId: m.params.requestId, ...(act === 'Fetch.failRequest' ? { errorReason: 'Aborted' } : {}) }, m.sessionId).catch(() => {});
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
          if (url.pathname.startsWith('/api/')) return realFetch(location.origin + url.pathname + url.search, init);
          return realFetch(input, init);
        };
        localStorage.setItem("adminToken", "fixture-admin-jwt");
        localStorage.setItem("gtst_admin_v2_sidebar_collapsed", "false");
      `
    },
    sessionId
  );

  const evaluate = async (exp) => {
    const r = await send('Runtime.evaluate', { expression: exp, returnByValue: true, awaitPromise: true, userGesture: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const wait = async (exp, label) => {
    const end = Date.now() + 10000;
    while (Date.now() < end) {
      if (await evaluate(exp)) return;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`Timed out waiting for ${label}. Body: ${await evaluate('document.body.innerText.slice(0, 500)')}`);
  };
  const clickButton = async (text) => {
    await wait(`Array.from(document.querySelectorAll('button')).some(b => b.textContent.includes(${JSON.stringify(text)}) && !b.disabled)`, `button ${text}`);
    await evaluate(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes(${JSON.stringify(text)}) && !b.disabled).click()`);
  };

  await send('Page.navigate', { url: `${origin}/admin/` }, sessionId);
  await clickButton('Live Invigilation');
  await wait('document.body.innerText.includes("Risk 68 (HIGH)") && document.body.innerText.includes("Neha Singh")', 'overview risk badges');

  // Filter High-Risk Alerts -> only Aarav Sharma visible
  await evaluate(`(() => {
    const sel = Array.from(document.querySelectorAll('select')).find(s => Array.from(s.options).some(o => o.value === 'HIGH_RISK'));
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, 'HIGH_RISK');
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await wait('document.body.innerText.includes("Aarav Sharma") && !document.body.innerText.includes("Neha Singh")', 'high risk filter');

  // Open Individual Student & Pause Exam via confirmation modal requiring reason
  await clickButton('VIEW STUDENT');
  await clickButton('Pause Exam');
  await wait('document.body.innerText.includes("Pause Student Examination")', 'pause confirmation modal');
  await evaluate(`(() => {
    const ta = document.querySelector('textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, 'Suspicious fullscreen exit cluster');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await clickButton('Confirm Action');
  await wait('document.body.innerText.includes("Resume Exam")', 'paused -> resume button rendered');
  assert.equal(recordedPauseCalls[0]?.reason, 'Suspicious fullscreen exit cluster');

  // Open 5. Alerts, Evidence & Policy sub-view
  await clickButton('5. Alerts, Evidence & Policy');
  await wait('document.body.innerText.includes("Cumulative risk score reached 68 (HIGH)") && document.body.innerText.includes("Save Risk Policy")', 'security alerts & policy tab');

  assert.deepEqual(exceptions, [], 'expected zero unhandled browser errors');
  console.log('PASS: Admin Risk Filters, Pause Intervention Modal, Alerts Queue & Risk Policy UI verified in headless Chrome.');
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

