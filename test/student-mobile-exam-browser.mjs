// Headless Chromium Mobile Emulation verification for Student "Continue to Exam" -> /exam flow
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdtemp, rm, access } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const chromePath = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
await access(chromePath);
await access(path.join(root, 'dist', 'index.html'));

const fakeJwtPayload = Buffer.from(JSON.stringify({
  candidateId: 'cand-m1',
  registrationId: 'REG-MOB-01',
  studentClass: '10',
  typ: 'student',
  exp: Math.floor(Date.now() / 1000) + 3600
})).toString('base64url');
const fakeToken = `eyJhbGciOiJIUzI1NiJ9.${fakeJwtPayload}.sig`;

let acceptedRules = false;
let lastSystemCheckBody = null;
let checkInPhotoUploads = 0;
let checkInPhotoBytes = 0;
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname.startsWith('/api/')) {
      let data = { success: true };
      if (url.pathname === '/api/exam/branding') {
        data = { success: true, branding: { examName: 'GTST Mobile Check', logoUrl: null } };
      } else if (url.pathname === '/api/exam/auth/heartbeat') {
        data = { success: true, token: fakeToken };
      } else if (url.pathname === '/api/exam/settings') {
        const pagePath = new URL(req.headers.referer || 'http://localhost/').pathname;
        const isSystemCheckPage = pagePath === '/system-check';
        data = {
          success: true,
          settings: {
            cameraRequired: isSystemCheckPage,
            photoCaptureEnabled: isSystemCheckPage,
            microphoneRequired: false,
            fullscreenRequired: false,
            proctoringEnabled: true,
            faceDetectionEnabled: false,
            videoRequired: false,
            networkMonitoringEnabled: true,
            tabSwitchMonitoringEnabled: true
          }
        };
      } else if (url.pathname === '/api/exam/mock-video') {
        data = { success: true, video: null };
      } else if (url.pathname === '/api/exam/rules') {
        data = { success: true, rules: [{ id: 'r1', text: 'Stay on the exam page.' }] };
      } else if (url.pathname === '/api/exam/preflight/system-check') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        try { lastSystemCheckBody = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { lastSystemCheckBody = null; }
        data = { success: true, systemCheckCompleted: true };
      } else if (url.pathname === '/api/exam/system-check/screenshot') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        checkInPhotoUploads += 1;
        checkInPhotoBytes = Buffer.concat(chunks).length;
        data = { success: true, captured: true };
      } else if (url.pathname === '/api/exam/preflight/rules-accepted') {
        acceptedRules = true;
        data = { success: true, acceptedAt: new Date().toISOString() };
      } else if (url.pathname === '/api/exam/session/start') {
        data = {
          success: true,
          waiting: false,
          session: { id: 'sess-mob-1', status: 'IN_PROGRESS', currentPosition: 0, totalQuestions: 1 },
          exam: { id: 'exam-mob-1', examName: 'GTST Mobile Check', totalQuestions: 1 },
          remainingSeconds: 60,
          examTiming: { remainingSeconds: 600, examEndAt: new Date(Date.now() + 600_000).toISOString() }
        };
      } else if (url.pathname === '/api/exam/info') {
        data = {
          success: true,
          subjects: [{ subjectId: 'sub-1', subjectKey: 'maths', subjectName: 'Maths', questionCount: 1, displayOrder: 1 }]
        };
      } else if (url.pathname === '/api/exam/navigation') {
        data = {
          success: true,
          questions: [{ id: 'q1', subjectKey: 'maths', subjectName: 'Maths', position: 0, sequenceNumber: 1, locked: false, visited: true, answer: null }]
        };
      } else if (url.pathname === '/api/exam/current-question') {
        data = {
          success: true,
          examComplete: false,
          sequenceNumber: 1,
          remainingSeconds: 60,
          subject: { subjectId: 'sub-1', subjectKey: 'maths', subjectName: 'Maths', questionCount: 1 },
          question: {
            id: 'q1',
            questionNumber: 1,
            sequenceNumber: 1,
            questionText: '2 + 2 = ?',
            options: { A: '3', B: '4', C: '5', D: '6' },
            marks: 2
          }
        };
      } else if (url.pathname === '/api/exam/session/control-state') {
        data = { success: true, sessionId: 'sess-mob-1', status: 'IN_PROGRESS', riskScore: 0, riskLevel: 'LOW', latestWarning: null };
      } else if (url.pathname === '/api/live-invigilation/config') {
        data = {
          success: true,
          enabled: true,
          configured: false,
          privacyNotice: { version: '2026-11-v1', title: 'Live Notice', monitored: 'Video', access: 'Admins', audioPolicy: 'Opt-in', retentionPolicy: 'Live' }
        };
      } else if (url.pathname.startsWith('/api/live-invigilation/')) {
        data = { success: true, messages: [], calls: [], liveSessionId: 'ls-mob-1' };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
      return;
    }

    if (url.pathname.startsWith('/socket.io')) {
      res.writeHead(404);
      res.end();
      return;
    }

    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const candidate = path.resolve(root, 'dist', relative);
    if (!candidate.startsWith(path.join(root, 'dist') + path.sep) && candidate !== path.join(root, 'dist')) {
      res.writeHead(403);
      res.end();
      return;
    }
    let file = path.extname(candidate) ? candidate : path.join(root, 'dist', 'index.html');
    try {
      await access(file);
    } catch {
      file = path.join(root, 'dist', 'index.html');
    }
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
    res.end(await readFile(file));
  } catch {
    if (!res.headersSent) {
      res.writeHead(500);
      res.end();
    }
  }
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const profile = await mkdtemp(path.join(os.tmpdir(), 'gtst-student-mobile-'));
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
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank'
    ],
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
      void send(act, { requestId: m.params.requestId, ...(act === 'Fetch.failRequest' ? { errorReason: 'Aborted' } : {}) }, m.sessionId).catch(() => { });
    }
  });

  const target = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  await send('Runtime.enable', {}, sessionId);
  await send('Network.enable', {}, sessionId);
  await send('Network.setUserAgentOverride', {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv8l'
  }, sessionId);
  await send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true
  }, sessionId);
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
        localStorage.setItem('gtst_student_session', ${JSON.stringify(JSON.stringify({
        student: { candidateId: 'cand-m1', registrationId: 'REG-MOB-01', fullName: 'Mobile Student', studentClass: '10', examName: 'GTST Mobile Check' },
        token: fakeToken
      }))});
        localStorage.setItem('gtst_exam_gates', ${JSON.stringify(JSON.stringify({
        registrationId: 'REG-MOB-01',
        systemCheckComplete: true,
        proctoringAcknowledged: false
      }))});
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

  await send('Page.navigate', { url: `${origin}/proctoring-rules` }, sessionId);
  await wait('document.body.innerText.includes("Allow Screen Share (Optional)")', 'optional mobile screen share prompt');
  await clickButton('Continue to Exam');
  await wait('location.pathname === "/exam" && document.body.innerText.includes("2 + 2 = ?")', 'mobile /exam question render');
  await wait('document.body.innerText.includes("Share My Screen")', 'mobile screen-share button when getDisplayMedia exists');
  assert.equal(acceptedRules, true);
  assert.deepEqual(exceptions, [], 'expected zero unhandled browser errors');
  console.log('PASS: Mobile browser with getDisplayMedia offers optional screen share access -> /exam renders Share My Screen with 0 runtime errors.');

  // Mobile browser without getDisplayMedia (iOS Safari / standard Android phone Chrome) renders Screen N/A (Mobile) cleanly
  const mobNoSsTarget = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId: mobNoSsSession } = await send('Target.attachToTarget', { targetId: mobNoSsTarget.targetId, flatten: true });
  const mEval = async (exp) => {
    const r = await send('Runtime.evaluate', { expression: exp, returnByValue: true, awaitPromise: true, userGesture: true }, mobNoSsSession);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const mWait = async (exp, label) => {
    const end = Date.now() + 10000;
    while (Date.now() < end) {
      if (await mEval(exp)) return;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`Timed out waiting for ${label}. Body: ${await mEval('document.body.innerText.slice(0, 500)')}`);
  };
  await send('Page.enable', {}, mobNoSsSession);
  await send('Runtime.enable', {}, mobNoSsSession);
  await send('Network.enable', {}, mobNoSsSession);
  await send('Network.setUserAgentOverride', {
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    platform: 'iPhone'
  }, mobNoSsSession);
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, mobNoSsSession);
  await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, mobNoSsSession);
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
        if (navigator.mediaDevices) {
          Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', { configurable: true, value: undefined });
        }
        Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: false });
        localStorage.setItem('gtst_student_session', ${JSON.stringify(JSON.stringify({
        student: { candidateId: 'cand-m1', registrationId: 'REG-MOB-01', fullName: 'Mobile Student', studentClass: '10', examName: 'GTST Mobile Check' },
        token: fakeToken
      }))});
        localStorage.setItem('gtst_exam_gates', ${JSON.stringify(JSON.stringify({
        registrationId: 'REG-MOB-01',
        systemCheckComplete: true,
        proctoringAcknowledged: true
      }))});
      `
    },
    mobNoSsSession
  );
  await send('Page.navigate', { url: `${origin}/exam` }, mobNoSsSession);
  await mWait('location.pathname === "/exam" && document.body.innerText.includes("Screen N/A (Mobile)")', 'mobile screen-share N/A indicator when getDisplayMedia absent');
  console.log('PASS: Mobile browser without getDisplayMedia (iOS Safari) degrades cleanly to Screen N/A (Mobile) without blocking.');

  // Desktop System Check screen-share permission gate test
  const deskTarget = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId: deskSession } = await send('Target.attachToTarget', { targetId: deskTarget.targetId, flatten: true });
  const dEval = async (exp) => {
    const r = await send('Runtime.evaluate', { expression: exp, returnByValue: true, awaitPromise: true, userGesture: true }, deskSession);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const dWait = async (exp, label) => {
    const end = Date.now() + 10000;
    while (Date.now() < end) {
      if (await dEval(exp)) return;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`Timed out waiting for ${label}. Body: ${await dEval('document.body.innerText.slice(0, 600)')}`);
  };
  const dClick = async (text) => {
    await dWait(`Array.from(document.querySelectorAll('button')).some(b => b.textContent.includes(${JSON.stringify(text)}) && !b.disabled)`, `desktop button ${text}`);
    await dEval(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes(${JSON.stringify(text)}) && !b.disabled).click()`);
  };
  await send('Page.enable', {}, deskSession);
  await send('Runtime.enable', {}, deskSession);
  await send('Network.enable', {}, deskSession);
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, deskSession);
  await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, deskSession);
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      const realFetch = window.fetch.bind(window);
      window.fetch = (input, init = {}) => {
        const url = new URL(typeof input === 'string' ? input : input.url, location.href);
        if (url.pathname.startsWith('/api/')) return realFetch(location.origin + url.pathname + url.search, init);
        return realFetch(input, init);
      };
      let shareAttempts = 0;
      if (!navigator.mediaDevices) navigator.mediaDevices = {};
      navigator.mediaDevices.getDisplayMedia = async () => {
        shareAttempts += 1;
        if (shareAttempts === 1) {
          const e = new DOMException('Permission denied', 'NotAllowedError');
          throw e;
        }
        const c = document.createElement('canvas');
        c.width = 640; c.height = 360;
        return c.captureStream(5);
      };
      localStorage.setItem('gtst_student_session', ${JSON.stringify(JSON.stringify({
        student: { candidateId: 'cand-m1', registrationId: 'REG-MOB-01', fullName: 'Desktop Student', studentClass: '10', examName: 'GTST Desktop Check' },
        token: fakeToken
      }))});
      localStorage.setItem('gtst_exam_gates', ${JSON.stringify(JSON.stringify({
        registrationId: 'REG-MOB-01',
        systemCheckComplete: false,
        proctoringAcknowledged: false
      }))});
    `
  }, deskSession);

  await send('Page.navigate', { url: `${origin}/system-check` }, deskSession);
  await dWait('document.body.innerText.includes("Allow Screen Share") && document.body.innerText.includes("Terms & Conditions")', 'desktop system checks');
  // 1st click denies -> stays blocked
  await dClick('Allow Screen Share');
  await dWait('document.body.innerText.includes("Retry Screen Share")', 'denied screen share blocks acceptance');
  // 2nd click grants -> unlocks Terms & Start Exam -> proceeds to /proctoring-rules -> /exam
  await dClick('Retry Screen Share');
  await dWait('document.body.innerText.includes("Shared") && Array.from(document.querySelectorAll("button")).some(b => b.textContent.includes("I Agree") && !b.disabled)', 'granted screen share unlocks terms');
  await dClick('I Agree — Accept Terms & Conditions');
  await dWait('location.pathname === "/proctoring-rules"', 'automatically navigated after check-in photo save');
  assert.equal(checkInPhotoUploads, 1, 'expected exactly one check-in photo upload');
  assert.ok(checkInPhotoBytes > 0, 'expected a non-empty check-in photo upload');
  assert.ok(lastSystemCheckBody, 'expected backend system-check confirmation');
  await dClick('Continue to Exam');
  await dWait('location.pathname === "/exam" && document.body.innerText.includes("2 + 2 = ?")', 'desktop /exam reached after screen share permission');
  assert.equal(lastSystemCheckBody?.screenShareSupported, true);
  assert.equal(lastSystemCheckBody?.screenShare, true);
  assert.deepEqual(exceptions, [], 'expected zero unhandled browser errors across desktop + mobile');
  console.log('PASS: Desktop System Check blocks acceptance until screen share permission is granted, uploads a check-in photo, then automatically reaches /exam.');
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
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => { });
}
