// Runs the built student frontend against an isolated in-memory API fixture.
// No production database, credentials, or remote server is used. Real Chromium
// Web Audio measures a generated MediaStream; hardware checks need a separate
// manual run on supported student devices.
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
const requests = [];
const cases = new Map();
const questions = [303, 101, 202].map((id, index) => ({
  id, questionNumber: index + 1, questionText: `Fixture question ${id}: choose an answer.`,
  options: { A: 'First option', B: 'Second option', C: 'Third option', D: 'Fourth option' }, marks: 1,
}));
const subject = { subjectId: 9, subjectKey: 'MATHEMATICS', subjectName: 'Mathematics', questionCount: questions.length, displayOrder: 1, durationSeconds: 180 };
const settings = { cameraRequired: false, photoCaptureEnabled: false, microphoneRequired: true,
  screenSharingRequired: true,
  fullscreenRequired: false, proctoringEnabled: false, faceDetectionEnabled: false, videoRequired: false,
  networkMonitoringEnabled: true, tabSwitchMonitoringEnabled: false };
// 'devices' requires camera, check-in photo and fullscreen through Chrome's
// fake capture device; 'offline' uses a short question timer.
function settingsFor(state) {
  if (['video', 'video-auto', 'video-gesture'].includes(state.name)) return { ...settings, videoRequired: true };
  if (state.name === 'offline-event') return { ...settings, proctoringEnabled: true, tabSwitchMonitoringEnabled: true };
  return state.name === 'devices' ? { ...settings, cameraRequired: true, photoCaptureEnabled: true, fullscreenRequired: true } : settings;
}
const questionSeconds = (state) => (state.name === 'offline' ? 4 : 60);
const exam = { id: 99, examName: 'GTST Browser Test', totalQuestions: 3, secondsPerQuestion: 60, totalDurationSeconds: 180, totalMarks: 3 };
function fixture(name) {
  if (!cases.has(name)) cases.set(name, {
    name, position: 0, answers: new Map(), locked: new Set(), logins: 0,
    startedAt: null, questionStartedAt: null, submittedAt: null, heartbeatCount: 0,
    resultFailuresRemaining: name === 'dashboard-retry' ? 1 : 0
  });
  return cases.get(name);
}
function timing(state) {
  const duration = state.name === 'deadline' ? 3 : 180;
  return { remainingSeconds: state.startedAt ? Math.max(0, duration - (Date.now() - state.startedAt) / 1000) : duration,
    examEndAt: state.startedAt ? new Date(state.startedAt + duration * 1000).toISOString() : null };
}
function finish(state) { state.submittedAt ||= new Date().toISOString(); return { success: true, examComplete: true, autoSubmitted: true, submitted: true, status: 'SUBMITTED', submittedAt: state.submittedAt, examTiming: timing(state) }; }
function current(state) {
  if (state.submittedAt) return finish(state);
  return { success: true, question: questions[state.position], subject, subjectIndex: 0, questionIndex: state.position,
    sequenceNumber: state.position + 1, selectedOption: state.answers.get(questions[state.position].id) ?? null,
    remainingSeconds: Math.max(0, questionSeconds(state) - (Date.now() - state.questionStartedAt) / 1000), examTiming: timing(state) };
}
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    if (!url.pathname.startsWith('/api/')) {
      const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      const candidate = path.resolve(root, 'dist', relative);
      if (!candidate.startsWith(path.join(root, 'dist') + path.sep) && candidate !== path.join(root, 'dist')) { response.writeHead(403); response.end(); return; }
      const file = path.extname(candidate) ? candidate : path.join(root, 'dist', 'index.html');
      const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.wasm': 'application/wasm' };
      let content;
      try { content = await readFile(file); } catch { response.writeHead(404); response.end(); return; }
      response.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
      response.end(content); return;
    }
    const state = fixture(request.headers['x-smoke-case'] || 'normal');
    let raw = ''; for await (const chunk of request) raw += chunk;
    const body = raw && (request.headers['content-type'] || '').includes('application/json') ? JSON.parse(raw) : {};
    requests.push({ case: state.name, method: request.method, path: url.pathname, body });
    let result; let status = 200;
    switch (url.pathname) {
      case '/api/exam/auth/login': {
        if (state.logins++) { status = 409; result = { message: 'Your exam is already active on another device.', code: 'SESSION_ACTIVE' }; break; }
        const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
        result = { success: true, token: `e30.${payload}.fixture`, student: { id: 1, name: 'Browser Student', registrationId: `SMOKE-${state.name}`, hallTicketNumber: 'HT-001', class: '10', examDate: 'Test fixture', examName: exam.examName } }; break;
      }
      case '/api/exam/auth/heartbeat':
        state.heartbeatCount += 1;
        result = {
          success: true,
          ...(state.name === 'dashboard-token-rotation' && state.heartbeatCount === 2
            ? { token: 'e30.eyJleHAiOjE3NjUzNzk0MDB9.fixture-rotated' }
            : {})
        };
        break;
      case '/api/exam/settings': result = { settings: settingsFor(state) }; break;
      case '/api/exam/system-check/screenshot': state.photoUploaded = true; result = { success: true, captured: true }; break;
      case '/api/exam/info': result = { success: true, exam, subjects: [subject], attempt: state.startedAt ? { status: state.submittedAt ? 'SUBMITTED' : 'IN_PROGRESS', submittedAt: state.submittedAt } : null }; break;
      case '/api/exam/mock-video': result = { video: state.videoURL ? { url: state.videoURL } : null }; break;
      case '/api/exam/rules': result = { rules: [{ id: 1, text: 'Read and accept the test fixture examination rules.' }] }; break;
      case '/api/exam/preflight/system-check':
        assert.equal(body.microphone, true);
        if (state.name === 'devices') { assert.equal(body.camera, true); assert.equal(body.fullscreen, true); assert.equal(state.photoUploaded, true); }
        result = { success: true, systemCheckCompleted: true }; break;
      case '/api/exam/preflight/rules-accepted': result = { success: true }; break;
      case '/api/exam/session/start':
        state.startedAt ||= Date.now(); state.questionStartedAt ||= Date.now();
        result = { success: true, session: { id: `attempt-${state.name}`, status: state.submittedAt ? 'SUBMITTED' : 'IN_PROGRESS', submittedAt: state.submittedAt }, exam, examTiming: timing(state) }; break;
      case '/api/exam/current-question': result = current(state); break;
      case '/api/exam/navigation': result = { success: true, questions: questions.map((question, index) => ({ id: question.id, sequenceNumber: index + 1, subjectKey: subject.subjectKey, locked: state.locked.has(question.id), answer: state.answers.get(question.id) ?? null })) }; break;
      case '/api/exam/answers/draft':
        assert.equal(body.questionId, questions[state.position].id); state.answers.set(body.questionId, body.selectedOption); result = { success: true, selectedOption: body.selectedOption }; break;
      case '/api/exam/answers': {
        assert.equal(body.questionId, questions[state.position].id);
        if ((Date.now() - state.questionStartedAt) / 1000 < questionSeconds(state)) state.answers.set(body.questionId, body.selectedOption);
        state.locked.add(body.questionId);
        if (timing(state).remainingSeconds <= 0 || state.position === questions.length - 1) result = finish(state);
        else { state.position += 1; state.questionStartedAt = Date.now(); const next = current(state); result = { ...next, question: undefined, nextQuestion: { ...next.question, subject }, nextSubjectIndex: 0, nextQuestionIndex: state.position }; }
        break;
      }
      case '/api/exam/session/submit': result = finish(state); break;
      case '/api/exam/proctoring/event':
        // Only the 'violations' case records events, like the real backend
        // (capture only: no limit, never blocks); every other case has
        // proctoring off.
        if (!['violations', 'offline-event'].includes(state.name)) { result = { success: true, recorded: false }; break; }
        state.violations = (state.violations || 0) + 1;
        result = { success: true, recorded: true, violation: true, violationCount: state.violations, blocked: false }; break;
      case '/api/exam/result':
        if (state.resultFailuresRemaining > 0) {
          state.resultFailuresRemaining -= 1;
          status = 503;
          result = { message: 'Temporary examination status failure' };
          break;
        }
        result = { success: true, submitted: Boolean(state.submittedAt), published: false, completion: state.submittedAt ? { submittedAt: state.submittedAt, totalQuestions: questions.length, attemptedQuestions: [...state.answers.values()].filter(Boolean).length, examName: exam.examName } : null };
        break;
      default:
        if (url.pathname.includes('branding')) result = { branding: { examName: exam.examName } };
        else if (url.pathname.includes('/auth/') || url.pathname === '/api/exam/presence' || url.pathname === '/api/exam/proctoring/event') result = { success: true, recorded: false };
        else { status = 404; result = { message: `Unknown fixture endpoint ${url.pathname}` }; }
    }
    response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(result));
  } catch (error) { response.writeHead(500, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ message: error.message })); }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
async function waitForApiRequestCount(caseName, method, endpoint, expectedCount) {
  const until = Date.now() + 10000;
  while (Date.now() < until) {
    const count = requests.filter((request) =>
      request.case === caseName && request.method === method && request.path === endpoint).length;
    if (count >= expectedCount) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`Timed out waiting for ${expectedCount} ${method} ${endpoint} requests in ${caseName}`);
}
const profile = await mkdtemp(path.join(os.tmpdir(), 'gtst-browser-flow-'));
let chrome; let socket; const exceptions = []; const dialogs = []; let stderr = '';
try {
  chrome = spawn(chromePath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-background-networking', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  const debugUrl = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Chromium did not expose a debugging endpoint')), 15000);
    chrome.on('error', reject); chrome.on('exit', (code) => reject(new Error(`Chromium exited ${code}`)));
    chrome.stderr.on('data', (chunk) => { stderr += chunk; const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (match) { clearTimeout(timeout); resolve(match[1]); } });
  });
  socket = new WebSocket(debugUrl); await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  let nextId = 0; const pending = new Map();
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++nextId; const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 15000);
    pending.set(id, { resolve, reject, timeout }); socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id) { const operation = pending.get(message.id); if (!operation) return; clearTimeout(operation.timeout); pending.delete(message.id); if (message.error) operation.reject(new Error(message.error.message)); else operation.resolve(message.result); }
    else if (message.method === 'Page.javascriptDialogOpening') {
      // The exam's beforeunload guard is accepted like a user confirming
      // the reload, and recorded so the test proves it is still active.
      dialogs.push(message.params.type);
      void send('Page.handleJavaScriptDialog', { accept: message.params.type === 'beforeunload' }, message.sessionId).catch(() => {});
    }
    else if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.text + ': ' + (message.params.exceptionDetails.exception?.description || ''));
    else if (message.method === 'Fetch.requestPaused') {
      const method = message.params.request.url.startsWith(origin) || message.params.request.url.startsWith('data:') ? 'Fetch.continueRequest' : 'Fetch.failRequest';
      void send(method, { requestId: message.params.requestId, ...(method === 'Fetch.failRequest' ? { errorReason: 'Aborted' } : {}) }, message.sessionId).catch(() => {});
    }
  });
  async function page(name, isolated = false) {
    const context = isolated ? await send('Target.createBrowserContext') : null;
    const target = await send('Target.createTarget', { url: 'about:blank', ...(context ? { browserContextId: context.browserContextId } : {}) });
    const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    await send('Page.enable', {}, sessionId); await send('Runtime.enable', {}, sessionId);
    await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId);
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.__smokeCase = ${JSON.stringify(name)};
      if (['video', 'video-auto', 'video-gesture'].includes(window.__smokeCase)) {
        window.__smokeYoutubeFailFirst = window.__smokeCase === 'video';
        window.__smokeAutoplayBlocksRemaining = window.__smokeCase === 'video' ? 1 : window.__smokeCase === 'video-gesture' ? 2 : 0;
        window.YT = {
          PlayerState: { ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 },
          Player: class {
            constructor(element, options) {
              this.options = options;
              this.duration = window.__smokeCase === 'video-auto' ? 15 : 4;
              this.currentTime = 0;
              this.state = 5;
              this.rate = 1;
              this.muted = false;
              this.fail = window.__smokeYoutubeFailFirst;
              window.__smokeYoutubeFailFirst = false;
              const iframe = document.createElement('iframe');
              iframe.src = 'https://www.youtube.com/embed/' + options.videoId + '?enablejsapi=1';
              iframe.title = 'YouTube video player';
              element.replaceWith(iframe);
              this.iframe = iframe;
              window.__smokeYoutubePlayer = this;
              setTimeout(() => {
                options.events.onReady({ target: this });
                options.events.onStateChange({ target: this, data: 5 });
                if (this.fail) setTimeout(() => options.events.onError({ target: this, data: 5 }), 100);
              }, 0);
            }
            playVideo() {
              if (this.fail || this.timer) return;
              if (window.__smokeAutoplayBlocksRemaining > 0) {
                window.__smokeAutoplayBlocksRemaining -= 1;
                this.options.events.onAutoplayBlocked({ target: this });
                return;
              }
              this.state = 1;
              this.options.events.onStateChange({ target: this, data: 1 });
              this.timer = setInterval(() => {
                this.currentTime = Math.min(this.duration, this.currentTime + 0.25);
                if (this.currentTime >= this.duration) {
                  clearInterval(this.timer);
                  this.timer = null;
                  this.state = 0;
                  this.options.events.onStateChange({ target: this, data: 0 });
                }
              }, 250);
            }
            pauseVideo() {
              if (this.timer) clearInterval(this.timer);
              this.timer = null;
              this.state = 2;
              this.options.events.onStateChange({ target: this, data: 2 });
            }
            seekTo(seconds) { this.currentTime = seconds; }
            mute() { this.muted = true; }
            unMute() { this.muted = false; }
            setPlaybackRate(rate) { this.rate = rate; }
            getPlaybackRate() { return this.rate; }
            getDuration() { return this.fail ? 0 : this.duration; }
            getCurrentTime() { return this.currentTime; }
            getPlayerState() { return this.state; }
            destroy() {
              if (this.timer) clearInterval(this.timer);
              this.iframe.remove();
            }
          }
        };
      }
      const realFetch = window.fetch.bind(window);
      window.fetch = (input, init = {}) => {
        const url = new URL(typeof input === 'string' ? input : input.url, location.href);
        if (url.pathname.startsWith('/api/')) {
          if (window.__smokeOffline) return Promise.reject(new TypeError('Failed to fetch'));
          if (window.__smokeDropNextDraft && url.pathname === '/api/exam/answers/draft') { window.__smokeDropNextDraft = false; return Promise.reject(new TypeError('Failed to fetch')); }
          if (window.__smokeDropDrafts && url.pathname === '/api/exam/answers/draft') return Promise.reject(new TypeError('Failed to fetch'));
          if (window.__smokeDropEvents && url.pathname === '/api/exam/proctoring/event') return Promise.reject(new TypeError('Failed to fetch'));
          return realFetch(location.origin + url.pathname + url.search, { ...init, headers: { ...init.headers, 'X-Smoke-Case': window.__smokeCase } });
        }
        return realFetch(input, init);
      };
      const NativeAudioContext = window.AudioContext;
      window.__smokeContexts = [];
      window.AudioContext = class extends NativeAudioContext { constructor(...args) { super(...args); window.__smokeContexts.push(this); } };
      let sourceContext, gain, destination;
      const realGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      window.__smokeDisplayRequests = 0;
      navigator.mediaDevices.getDisplayMedia = async () => { window.__smokeDisplayRequests += 1; throw new Error('Screen capture must not be requested'); };
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        if (constraints.video && !constraints.audio && window.__smokeCase === 'devices') return realGetUserMedia(constraints);
        if (!constraints.audio) throw new Error('This smoke fixture enables microphone only');
        if (!sourceContext) { sourceContext = new NativeAudioContext(); const oscillator = sourceContext.createOscillator(); gain = sourceContext.createGain(); gain.gain.value = 0; destination = sourceContext.createMediaStreamDestination(); oscillator.connect(gain); gain.connect(destination); oscillator.start(); await sourceContext.resume(); }
        return destination.stream.clone();
      };
      window.__smokeSound = async (enabled) => { gain.gain.value = enabled ? 0.15 : 0; await sourceContext.resume(); };
    ` }, sessionId);
    const evaluate = async (expression) => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }, sessionId);
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    const wait = async (expression, label, timeoutMs = 10000) => {
      const until = Date.now() + timeoutMs;
      while (Date.now() < until) { if (await evaluate(expression)) return; await new Promise((resolve) => setTimeout(resolve, 80)); }
      throw new Error(`Timed out waiting for ${label}. Page: ${await evaluate('document.body.innerText')}`);
    };
    const click = async (text) => {
      await wait(`Array.from(document.querySelectorAll('button')).some(button => button.textContent.includes(${JSON.stringify(text)}) && !button.disabled)`, `enabled ${text}`);
      await evaluate(`Array.from(document.querySelectorAll('button')).find(button => button.textContent.includes(${JSON.stringify(text)}) && !button.disabled).click()`);
    };
    const resize = async (width, height) => {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);
    };
    const login = async () => {
      await send('Page.navigate', { url: origin }, sessionId);
      await wait('!!document.querySelector("#aadhaarNumber")', 'login inputs');
      await evaluate(`for (const [id, value] of [['aadhaarNumber', '123456789012'], ['dateOfBirth', '2000-01-01']]) { const input = document.getElementById(id); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); }`);
      await click('Login');
    };
    // Waits for the NEW document, never the page that was being reloaded.
    const reload = async () => {
      const before = dialogs.length;
      await evaluate('window.__smokeBeforeReload = true');
      await send('Page.reload', {}, sessionId);
      await wait('!window.__smokeBeforeReload && document.readyState === "complete"', 'reloaded document');
      return dialogs.slice(before);
    };
    return { sessionId, evaluate, wait, click, login, reload, resize };
  }
  async function enterExam(p, rulesOnly = false) {
    await enterSystemCheck(p);
    await p.wait('!!document.querySelector("[role=meter]")', 'microphone system check');
    await p.wait('window.__smokeContexts.length > 0', 'microphone audio context');
    await p.wait('document.querySelector("[role=meter]").getAttribute("aria-valuenow") === "0"', 'silent microphone meter');
    assert.equal(await p.evaluate('Array.from(document.querySelectorAll("button")).find(button => button.textContent.includes("I Agree")).disabled'), true, 'silence must prevent continuing');
    await p.evaluate('window.__smokeContexts[0].suspend()'); await p.click('Start Microphone Test');
    await p.evaluate('window.__smokeSound(true)');
    await p.wait('document.body.innerText.includes("Your microphone test passed")', 'real Web Audio input proof');
    assert.ok(await p.evaluate('Number(document.querySelector("[role=meter]").getAttribute("aria-valuenow"))') > 0);
    if (p.devices) {
      await p.wait('!!document.querySelector("video") && document.querySelector("video").readyState >= 2', 'fake camera frames');
      await p.click('Enter Fullscreen'); await p.wait('!!document.fullscreenElement', 'fullscreen entered');
    }
    await p.click('I Agree');
    if (rulesOnly) {
      await p.wait('location.pathname === "/proctoring-rules" || (window.__smokeCase === "video-auto" && location.pathname === "/exam")', 'rules or automatically completed video');
      return;
    }
    await p.wait('!!document.querySelector("#active-question")', 'first question');
  }
  async function enterDashboard(p) {
    await p.login();
    await p.wait('location.pathname === "/dashboard" && !!document.querySelector(".confirm-card") && (() => { const values = Array.from(document.querySelectorAll(".student-info-grid .info-item .v")).map(node => node.textContent); return values.includes("Browser Student") && values.includes("HT-001") && values.includes("10") && values.includes("Test fixture") && values.some(value => value.includes("SMOKE-")); })()', 'integrated dashboard with API student details');
  }
  async function enterSystemCheck(p) {
    await p.login();
    await p.wait('location.pathname === "/dashboard" && !!document.querySelector(".confirm-card")', 'integrated student dashboard');
    await p.evaluate('document.querySelector("input[type=checkbox]").click()');
    await p.click('Start Examination');
    await p.wait('location.pathname === "/system-check" && Array.from(document.querySelectorAll(".sysreq-check-row")).some(row => row.innerText.includes("Screen Sharing"))', 'system check requirement rows');
  }
  async function checkScreenShareFullscreenOrder(p) {
    return p.evaluate(`(() => {
      const rows = Array.from(document.querySelectorAll(".sysreq-check-row"));
      const screenShare = rows.find(row => row.innerText.includes("Screen Sharing"));
      const fullscreen = rows.find(row => row.innerText.includes("Fullscreen Mode"));
      return Boolean(screenShare && fullscreen && screenShare.getBoundingClientRect().top < fullscreen.getBoundingClientRect().top);
    })()`);
  }
  if (process.env.GTST_VIDEO_ONLY !== '1') {
  const tokenRotation = await page('dashboard-token-rotation');
  await enterDashboard(tokenRotation);
  await tokenRotation.evaluate('history.pushState({}, "", "/student-confirm"); window.dispatchEvent(new PopStateEvent("popstate"))');
  await tokenRotation.wait('location.pathname === "/dashboard" && !!document.querySelector(".confirm-card")', 'legacy confirmation route redirects to dashboard');
  await waitForApiRequestCount('dashboard-token-rotation', 'POST', '/api/exam/auth/heartbeat', 1);
  await tokenRotation.evaluate('window.dispatchEvent(new Event("online"))');
  await tokenRotation.wait('JSON.parse(localStorage.getItem("gtst_student_session") || "{}").token?.includes("fixture-rotated")', 'heartbeat token rotation');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(requests.filter((request) => request.case === 'dashboard-token-rotation' && request.method === 'GET' && request.path === '/api/exam/result').length, 1, 'token rotation does not refetch dashboard result');
  assert.equal(requests.filter((request) => request.case === 'dashboard-token-rotation' && request.method === 'GET' && request.path === '/api/exam/info').length, 0, 'static dashboard exam info does not fetch exam configuration');

  const dashboardRetry = await page('dashboard-retry');
  await enterDashboard(dashboardRetry);
  await dashboardRetry.wait('document.body.innerText.includes("Temporary examination status failure")', 'dashboard status error');
  await dashboardRetry.click('Retry Status Check');
  await waitForApiRequestCount('dashboard-retry', 'GET', '/api/exam/result', 2);
  await dashboardRetry.wait('document.body.innerText.includes("MINUTES") && !document.body.innerText.includes("Temporary examination status failure")', 'dashboard status retry succeeds');
  assert.equal(requests.filter((request) => request.case === 'dashboard-retry' && request.method === 'GET' && request.path === '/api/exam/result').length, 2, 'failed result request can be retried');
  assert.equal(requests.filter((request) => request.case === 'dashboard-retry' && request.method === 'GET' && request.path === '/api/exam/info').length, 0, 'dashboard exam information remains static');
  assert.deepEqual(await dashboardRetry.evaluate('Array.from(document.querySelectorAll(".section-pattern-mini .row")).map(row => row.innerText.replace(/\\s+/g, " ").trim())'), [
    '📖 English 15 Q · 15 min',
    '📐 Mathematics 15 Q · 15 min',
    '🔬 Science 15 Q · 15 min',
    '🧠 Reasoning 15 Q · 15 min'
  ], 'exam information uses the four requested static subject rows');
  assert.equal(await dashboardRetry.evaluate('document.querySelector(".dash-grid > .card:nth-child(2)").innerText.includes("Scheduled:")'), false, 'exam information does not display a scheduled date');
  await dashboardRetry.resize(390, 844);
  assert.equal(await dashboardRetry.evaluate('getComputedStyle(document.querySelector(".dash-grid")).gridTemplateColumns.split(" ").length'), 1, 'dashboard cards stack on mobile');
  assert.equal(await dashboardRetry.evaluate('Array.from(document.querySelectorAll(".section-pattern-mini .row")).every(row => row.scrollWidth <= row.clientWidth)'), true, 'subject rows fit on mobile');
  await dashboardRetry.resize(1440, 1000);
  assert.equal(await dashboardRetry.evaluate('getComputedStyle(document.querySelector(".dash-grid")).gridTemplateColumns.split(" ").length'), 2, 'dashboard cards use two columns on desktop');
  assert.equal(await dashboardRetry.evaluate('document.querySelector(".footer-copy").textContent.trim()'), '© 2026 · GTST+ MOCK EXAM 2');

  if (process.env.GTST_SYSTEM_CHECK_ONLY === '1') {
    const systemCheck = await page('system-check-order');
    await enterSystemCheck(systemCheck);
    assert.equal(await checkScreenShareFullscreenOrder(systemCheck), true, 'screen sharing appears before fullscreen on desktop');
    await systemCheck.resize(390, 844);
    assert.equal(await checkScreenShareFullscreenOrder(systemCheck), true, 'screen sharing appears before fullscreen on mobile');
    console.log('PASS: screen-sharing and fullscreen checks retain order on desktop and mobile.');
  }

  if (process.env.GTST_DASHBOARD_ONLY !== '1' && process.env.GTST_SYSTEM_CHECK_ONLY !== '1') {
  const normal = await page('normal'); await enterExam(normal);
  const normalRequestCount = (method, endpoint) => requests.filter((request) =>
    request.case === 'normal' && request.method === method && request.path === endpoint).length;
  assert.equal(normalRequestCount('POST', '/api/exam/session/start'), 1, 'one acknowledged dashboard start initializes one exam session');
  assert.equal(normalRequestCount('GET', '/api/exam/result'), 1, 'the dashboard loads the student result once');
  assert.equal(normalRequestCount('GET', '/api/exam/info'), 1, 'exam info is fetched for exam initialization only');
  assert.equal(await normal.evaluate('document.querySelector("#active-question").textContent'), questions[0].questionText);
  assert.equal(await normal.evaluate('window.__smokeDisplayRequests'), 0, 'legacy screen-sharing setting must not request capture');
  const systemCheckRequest = requests.find(r => r.case === 'normal' && r.path === '/api/exam/preflight/system-check');
  assert.equal(systemCheckRequest.body.screenSharing, undefined);
  assert.equal(systemCheckRequest.body.screenSharingSupported, undefined);
  assert.equal(await normal.evaluate('Array.from(document.querySelectorAll("button")).some(button => /Previous|Bookmark|Mark (as|for) review/i.test(button.textContent))'), false);
  assert.equal(await normal.evaluate('Array.from(document.querySelectorAll(".exam-side-actions button")).map(button => button.textContent.trim()).join(",")'), 'Review the Exam,Submit the Exam');
  assert.equal(await normal.evaluate('document.querySelector(".exam-side-actions").getBoundingClientRect().bottom <= document.querySelector(".exam-proctor-panel").getBoundingClientRect().top'), true, 'Review/Submit sit above the proctoring monitor');
  assert.equal(await normal.evaluate('[".subject-summary-name", ".subject-summary-count"].map(sel => document.querySelector(".subject-summary-card " + sel).textContent.trim()).join(" ")'), 'Mathematics 0 / 3 Answered');
  await normal.evaluate('document.querySelectorAll("input[type=radio]")[1].click()');
  await normal.wait('document.body.innerText.includes("Answer saved.")', 'answer draft save');
  assert.equal(await normal.evaluate('[".subject-summary-name", ".subject-summary-count"].map(sel => document.querySelector(".subject-summary-card " + sel).textContent.trim()).join(" ")'), 'Mathematics 1 / 3 Answered', 'subject count updates as the student answers');
  assert.equal(await normal.evaluate('document.querySelectorAll(".subject-question-grid button, .subject-question-grid a").length'), 0, 'subject grid is status only');
  assert.equal(await normal.evaluate('Array.from(document.querySelectorAll(".exam-actions-row button")).find(button => button.textContent.trim() === "Skip").disabled'), true, 'Skip is disabled once an answer is selected');
  await normal.click('Review'); await normal.wait('!!document.querySelector(".review-modal")', 'review modal');
  assert.equal(await normal.evaluate('Array.from(document.querySelectorAll(".review-cell")).map(cell => cell.className.replace("review-cell", "").trim()).join("|")'), 'current answered|upcoming|upcoming');
  await normal.click('Continue Exam'); await normal.wait('!document.querySelector(".review-modal")', 'review closed');
  await normal.evaluate('history.back()'); await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(await normal.evaluate('location.pathname'), '/exam', 'browser Back cannot leave the exam');
  assert.equal(await normal.evaluate('document.querySelector("#active-question").textContent'), questions[0].questionText);
  assert.deepEqual(await normal.reload(), ['beforeunload'], 'the exam page still guards against accidental reload');
  await normal.wait('!!document.querySelector("#active-question")', 'question restored after refresh');
  assert.equal(await normal.evaluate('document.querySelector("#active-question").textContent'), questions[0].questionText);
  assert.equal(await normal.evaluate('document.querySelectorAll("input[type=radio]")[1].checked'), true, 'answer restored by question ID');
  await normal.click('Next'); await normal.wait(`document.querySelector('#active-question')?.textContent === ${JSON.stringify(questions[1].questionText)}`, 'second fixed question');
  await normal.evaluate('window.__smokeDropNextDraft = true; document.querySelectorAll("input[type=radio]")[2].click()');
  await normal.wait('document.body.innerText.includes("Answer pending")', 'pending answer after network failure');
  await normal.evaluate('window.dispatchEvent(new Event("offline")); window.dispatchEvent(new Event("online"))');
  await normal.wait('document.body.innerText.includes("Answer saved.")', 'reconnected answer save');
  assert.equal(fixture('normal').answers.get(questions[1].id), 'C');
  const secondDevice = await page('normal', true); await secondDevice.login(); await secondDevice.wait('document.body.innerText.includes("already active on another device")', 'second-device conflict message');
  await send('Page.bringToFront', {}, normal.sessionId);
  await normal.click('Next'); await normal.wait(`document.querySelector('#active-question')?.textContent === ${JSON.stringify(questions[2].questionText)}`, 'third fixed question');
  await normal.evaluate('document.querySelectorAll("input[type=radio]")[0].click()'); await normal.click('Save & Submit');
  await normal.wait('document.body.innerText.includes("Exam Completed Successfully")', 'completion page');
  assert.equal(fixture('normal').submittedAt !== null, true);
  assert.deepEqual([...fixture('normal').answers], [[303, 'B'], [101, 'C'], [202, 'A']]);
  console.log('PASS: login, confirmation, dashboard, silent mic gate, gesture activation, real audio detection, rules, fixed sequence, draft restore, reconnect, second-device message, submission/completion.');
  const deadline = await page('deadline', true); await enterExam(deadline);
  await deadline.evaluate('document.querySelectorAll("input[type=radio]")[3].click()');
  await deadline.wait('document.body.innerText.includes("Exam Completed Successfully")', 'automatic deadline submission', 8000);
  assert.equal(fixture('deadline').answers.get(303), 'D');
  assert.equal(fixture('deadline').submittedAt !== null, true);
  console.log('PASS: server-anchored exam countdown automatically saves the current answer and completes the attempt.');

  const offline = await page('offline', true); await enterExam(offline);
  await offline.wait('document.body.innerText.includes("remaining for this question!") && document.querySelector(`[aria-label="Question time remaining"]`).classList.contains("timer-final")', 'question 20-second warning');
  await offline.evaluate('document.querySelectorAll("input[type=radio]")[1].click()');
  await offline.wait('document.body.innerText.includes("Answer saved.")', 'draft saved before going offline');
  await offline.evaluate('window.__smokeOffline = true; window.dispatchEvent(new Event("offline"))');
  await offline.wait("document.querySelector(\"[aria-label='Question time remaining'] span\")?.textContent === \"00:00\"", 'question timer expired while offline', 10000);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(await offline.evaluate('document.querySelector("#active-question").textContent'), questions[0].questionText, 'no advance while offline');
  await offline.evaluate('window.__smokeOffline = false; window.dispatchEvent(new Event("online"))');
  await offline.wait(`document.querySelector('#active-question')?.textContent === ${JSON.stringify(questions[1].questionText)}`, 'automatic advance after reconnect', 10000);
  assert.equal(fixture('offline').answers.get(questions[0].id), 'B', 'the timely draft is kept');
  assert.equal(fixture('offline').locked.has(questions[0].id), true);
  assert.equal(fixture('offline').logins, 1, 'reconnecting needs no new login');
  console.log('PASS: a question that expires while offline advances automatically on reconnect, keeping the saved draft.');

  const devices = await page('devices', true); devices.devices = true; await enterExam(devices);
  for (const width of [320, 375, 768, 1024, 1440]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false }, devices.sessionId);
    await devices.evaluate('window.scrollTo(0, document.body.scrollHeight)');
    assert.equal(await devices.evaluate('document.querySelector(".exam-camera-preview").getBoundingClientRect().top <= 12'), true, `camera stays at the top at ${width}px`);
    assert.equal(await devices.evaluate('document.querySelector(".exam-camera-preview").parentElement.classList.contains("exam-header")'), true, `camera preview is anchored in the exam header at ${width}px`);
    assert.equal(await devices.evaluate('document.documentElement.scrollWidth <= innerWidth'), true, `no horizontal overflow at ${width}px`);
    await devices.evaluate('window.scrollTo(0,0)');
  }
  await send('Emulation.clearDeviceMetricsOverride', {}, devices.sessionId);
  console.log('PASS: exam layout fits 320, 375, 768, 1024 and 1440px; camera remains at the top after scrolling.');
  assert.equal(await devices.evaluate('!!document.fullscreenElement'), true, 'exam runs in fullscreen');
  assert.equal(await devices.evaluate('!!document.querySelector(".exam-camera-preview video")?.srcObject'), true, 'camera feed shown during the exam');
  await devices.evaluate('document.querySelectorAll("input[type=radio]")[2].click()');
  await devices.wait('document.body.innerText.includes("Answer saved.")', 'devices draft save');
  assert.deepEqual(await devices.reload(), ['beforeunload']);
  await devices.wait('document.readyState === "complete" && (document.fullscreenElement || document.body.innerText.includes("Full-Screen Mode Required"))', 'devices permission recovery');
  if (!await devices.evaluate('!!document.fullscreenElement')) await devices.click('Return to Full Screen');
  await devices.wait('!!document.querySelector("#active-question")', 'devices question restored after refresh');
  // Headless Chromium keeps fullscreen across a reload (a desktop browser
  // drops it); either way the overlay must match the real state.
  assert.equal(await devices.evaluate('document.body.innerText.includes("Full-Screen Mode Required") === !document.fullscreenElement'), true);
  // Leaving fullscreen (Esc) blocks the exam behind the overlay and is reported.
  if (await devices.evaluate('!!document.fullscreenElement')) await devices.evaluate('document.exitFullscreen()');
  await devices.wait('document.body.innerText.includes("Full-Screen Mode Required")', 'fullscreen overlay after leaving fullscreen');
  await devices.wait('true', 'settle');
  assert.ok(requests.some((entry) => entry.case === 'devices' && entry.body?.eventType === 'FULLSCREEN_EXIT'), 'fullscreen exit reported');
  await devices.click('Return to Full Screen');
  await devices.wait('!!document.fullscreenElement && !document.body.innerText.includes("Full-Screen Mode Required")', 'fullscreen restored');
  assert.equal(await devices.evaluate('document.querySelector("#active-question").textContent'), questions[0].questionText);
  assert.equal(await devices.evaluate('document.querySelectorAll("input[type=radio]")[2].checked'), true);
  for (const index of [0, 1]) {
    await devices.click('Next');
    await devices.wait(`document.querySelector('#active-question')?.textContent === ${JSON.stringify(questions[index + 1].questionText)}`, `devices question ${index + 2}`);
    await devices.evaluate('document.querySelectorAll("input[type=radio]")[0].click()');
    await devices.wait('document.body.innerText.includes("Answer saved.")', `devices answer ${index + 2}`);
  }
  await devices.click('Save & Submit');
  await devices.wait('document.body.innerText.includes("Exam Completed Successfully")', 'devices completion page');
  assert.equal(fixture('devices').photoUploaded, true);
  assert.deepEqual([...fixture('devices').answers], [[303, 'C'], [101, 'A'], [202, 'A']]);
  console.log('PASS: camera, check-in photo and fullscreen required; fullscreen recovery after refresh; submission.');

  const early = await page('early', true); await enterExam(early);
  // An inline status keeps the student on the same question.
  await early.click('Next');
  await early.wait('!!document.querySelector(".unanswered-message")', 'inline no-answer message');
  assert.equal(await early.evaluate('!!document.querySelector("[role=alertdialog]")'), false, 'no unanswered popup');
  assert.equal(await early.evaluate('document.querySelector("#active-question").textContent'), questions[0].questionText, 'Next keeps the unanswered question');
  assert.equal(fixture('early').position, 0, 'nothing was locked or advanced');
  await early.evaluate('document.querySelectorAll("input[type=radio]")[2].click()');
  await early.wait('!document.querySelector(".unanswered-message")', 'selection clears the inline message');
  await early.wait('document.body.innerText.includes("Answer saved.")', 'early draft save');
  await early.click('Submit'); await early.wait('document.body.innerText.includes("Submit Examination?")', 'submit confirmation');
  assert.equal(await early.evaluate('document.body.innerText.includes("You have answered 1 of 3 questions. 2 questions will be submitted as unanswered.")'), true);
  await early.click('Confirm Submission');
  await early.wait('document.body.innerText.includes("Exam Completed Successfully")', 'early submission completion page');
  assert.equal(fixture('early').submittedAt !== null, true);
  assert.deepEqual([...fixture('early').answers], [[303, 'C']]);
  console.log('PASS: review, subject-wise counts, back navigation blocked, early submission through the secure submit endpoint.');

  const pendingSubmit = await page('pending-submit', true); await enterExam(pendingSubmit);
  await pendingSubmit.evaluate('document.querySelectorAll("input[type=radio]")[0].click()');
  await pendingSubmit.wait('document.body.innerText.includes("Answer saved.")', 'original draft saved');
  await pendingSubmit.evaluate('window.__smokeDropDrafts = true; document.querySelectorAll("input[type=radio]")[3].click()');
  await pendingSubmit.wait('document.body.innerText.includes("Answer pending")', 'latest selection pending');
  await pendingSubmit.click('Submit the Exam'); await pendingSubmit.click('Confirm Submission');
  await pendingSubmit.wait('document.querySelector("[role=alert]")?.textContent.includes("Unable to reach") || document.querySelector(".modal-card [role=alert]")?.textContent.includes("Unable to reach")', 'failed flush stays retryable');
  assert.equal(fixture('pending-submit').submittedAt, null, 'a failed latest draft must not finalize the attempt');
  assert.equal(fixture('pending-submit').answers.get(303), 'A', 'only the old saved selection is on the server');
  assert.equal(requests.filter(r => r.case === 'pending-submit' && r.path === '/api/exam/session/submit').length, 0);
  assert.equal(await pendingSubmit.evaluate('JSON.parse(sessionStorage.getItem("gtst_pending_answer_attempt-pending-submit")).selectedOption'), 'D', 'pending selection survives failed submission');
  await pendingSubmit.evaluate('window.__smokeDropDrafts = false');
  await pendingSubmit.click('Confirm Submission');
  await pendingSubmit.wait('document.body.innerText.includes("Exam Completed Successfully")', 'pending submission retry');
  assert.equal(fixture('pending-submit').answers.get(303), 'D', 'latest selection saved before finalizing');
  assert.equal(requests.filter(r => r.case === 'pending-submit' && r.path === '/api/exam/session/submit').length, 1);
  console.log('PASS: failed latest autosave prevents submission, retains the pending selection, and retries it before finalization.');

  const offlineEvent = await page('offline-event', true); await enterExam(offlineEvent);
  await offlineEvent.evaluate('window.__smokeDropEvents = true; window.dispatchEvent(new Event("offline"))');
  await offlineEvent.wait('document.body.innerText.includes("monitoring event")', 'offline monitoring queue');
  await offlineEvent.evaluate('window.__smokeDropEvents = false; window.dispatchEvent(new Event("online"))');
  await offlineEvent.wait('!document.body.innerText.includes("waiting to save")', 'queued connection event acknowledged');
  assert.ok(requests.some(r => r.case === 'offline-event' && r.body?.eventType === 'NETWORK_DISCONNECT' && r.body.clientEventId && r.body.occurredAt));
  await offlineEvent.click('Submit the Exam'); await offlineEvent.click('Confirm Submission');
  await offlineEvent.wait('document.body.innerText.includes("Exam Completed Successfully")', 'offline-event case finalized');
  console.log('PASS: legacy screen-sharing settings do not request capture or add a system-check gate; offline monitoring events still retry with stable IDs.');

  const violations = await page('violations', true); await enterExam(violations);
  const rightClick = 'document.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))';
  await violations.evaluate(rightClick);
  await violations.wait('document.body.innerText.includes("Right-Click Used") && document.body.innerText.includes("Violation Recorded")', 'right-click violation popup');
  assert.equal(await violations.evaluate('/\\d\\/3|Warning \\d/.test(document.querySelector(".violation-card").innerText)'), false, 'no N/3 count in the popup');
  await violations.click('I Understand'); await violations.wait('!document.querySelector(".violation-card")', 'popup dismissed');
  await violations.evaluate('window.dispatchEvent(new Event("blur"))');
  await violations.wait('document.body.innerText.includes("Exam Window Left") && document.body.innerText.includes("Violation Recorded")', 'second violation popup');
  await violations.click('I Understand');
  await new Promise((resolve) => setTimeout(resolve, 3200)); // the page's own right-click coalescing window
  await violations.evaluate(rightClick);
  await violations.wait('document.body.innerText.includes("Right-Click Used") && !!document.querySelector(".violation-card")', 'third violation popup');
  await violations.click('I Understand');
  assert.equal(fixture('violations').violations, 3, 'every violation is recorded');
  assert.equal(await violations.evaluate('!!document.querySelector("#active-question") && !document.body.innerText.includes("Examination Blocked")'), true, 'the exam continues after any number of violations');
  // Skip explicitly leaves the question unanswered.
  await violations.click('Next');
  await violations.wait('!!document.querySelector(".unanswered-message")', 'inline no-answer warning');
  await violations.click('Skip');
  await violations.wait(`document.querySelector('#active-question')?.textContent === ${JSON.stringify(questions[1].questionText)}`, 'advanced without an answer');
  assert.equal(fixture('violations').locked.has(questions[0].id), true);
  assert.equal(fixture('violations').answers.get(questions[0].id) ?? null, null, 'left unanswered');
  console.log('PASS: Next without an answer shows an inline message; explicit Skip moves on unanswered.');
  console.log('PASS: violations are captured with a reason popup (no N/3); the exam is never blocked.');

  const unrecordedViolation = await page('unrecorded-violation', true); await enterExam(unrecordedViolation);
  await unrecordedViolation.evaluate(rightClick);
  await unrecordedViolation.wait('document.body.innerText.includes("Right-Click Used") && document.body.innerText.includes("Violation Detected")', 'popup for detected violation when recording is disabled');
  assert.equal(await unrecordedViolation.evaluate('document.querySelector(".violation-card .violation-note").innerText.includes("recording is disabled")'), true,
    'popup explains when a detected violation was not recorded');
  await unrecordedViolation.click('I Understand');
  console.log('PASS: detected violations use the popup even when the admin has disabled event recording.');
  }
  }

  if (process.env.GTST_DASHBOARD_ONLY !== '1' && process.env.GTST_SYSTEM_CHECK_ONLY !== '1') {
  const video = await page('video', true);
  await enterExam(video, true);
  await video.wait('document.body.innerText.includes("The YouTube video could not be loaded or played")', 'actionable YouTube player error');
  assert.equal(await video.evaluate('location.pathname === "/proctoring-rules"'), true, 'a failed player stays on the rules page');
  assert.deepEqual(await video.evaluate(`Array.from(document.querySelectorAll(".rules-text-col .instructions-list li > span:last-child"), item => item.textContent)`), [
    'Log in and complete all system checks only during the permitted exam window.',
    'Keep your camera and microphone switched on and unmuted for the entire duration of the exam.',
    'Remain visible within the camera frame at all times and do not leave your seat.',
    'Do not use mobile phones, books, notes, or any other external assistance.',
    'Do not communicate with any other person during the examination.',
    'Do not switch tabs, minimize the window, or exit fullscreen mode once the exam has started.',
    'Copying, screenshotting, recording or sharing exam content in any form is strictly prohibited.',
    'Report any technical issue immediately using the Help / Support option — do not close the browser.',
    'The exam will be automatically submitted once the time limit expires; no extensions will be granted.',
    'Violation of any of the above rules may lead to disqualification and cancellation of your candidature.',
  ], 'the rules card displays all ten exact static rules');
  assert.equal(await video.evaluate('document.querySelector(".rules-text-col h2").textContent'), 'Rules & Regulations');
  assert.equal(await video.evaluate('document.querySelector(".rules-text-col .sysreq-hint").textContent'), 'Please read all the rules carefully before proceeding.');
  assert.equal(await video.evaluate('document.querySelector(".rules-text-col strong").textContent'), 'Watch the complete video to continue. Skipping is disabled.');
  assert.equal(requests.filter((entry) => entry.case === 'video' && entry.path === '/api/exam/rules').length, 0, 'static rules do not trigger a rules API request');
  await video.resize(1440, 1000);
  assert.equal(await video.evaluate('getComputedStyle(document.querySelector(".rules-layout")).gridTemplateColumns.split(" ").length'), 2, 'video and rules use two columns on desktop');
  await video.resize(390, 844);
  assert.equal(await video.evaluate('getComputedStyle(document.querySelector(".rules-layout")).gridTemplateColumns.split(" ").length'), 1, 'video and rules stack on mobile');
  await video.resize(1440, 1000);
  assert.equal(await video.evaluate('Array.from(document.querySelectorAll("button")).some(b => b.textContent.includes("Continue to Exam"))'), false, 'continue button is absent');
  await video.reload();
  await video.wait('location.pathname === "/proctoring-rules" && document.body.innerText.includes("The YouTube video could not be loaded or played")', 'refresh leaves the video gate incomplete');
  await video.click('Retry Video');
  await video.wait('document.querySelector(".proctoring-youtube-player iframe")?.src.includes("/embed/Hc2Mt9bHDfg") && window.__smokeYoutubePlayer.muted && Number(document.querySelector("[aria-label=\\"Video progress\\"]").getAttribute("aria-valuenow")) > 0', 'muted autoplay fallback starts playback');
  assert.equal(await video.evaluate('!!document.querySelector(".proctoring-video-play")'), false, 'successful muted fallback does not require a manual start');
  assert.equal(await video.evaluate('document.body.innerText.includes("The video is playing muted because your browser blocked autoplay with sound.")'), true, 'muted fallback explains why sound is off');
  assert.equal(await video.evaluate('Array.from(document.querySelectorAll("button")).some(b => b.textContent.includes("Continue to Exam"))'), false, 'continue button remains absent before playback');
  await video.evaluate('window.__smokeYoutubePlayer.seekTo(3.5, true)');
  await video.wait('window.__smokeYoutubePlayer.getCurrentTime() < 1.25', 'seek-ahead blocked by watched-time tracking');
  await video.click('Enable sound');
  await video.wait('!window.__smokeYoutubePlayer.muted && !document.body.innerText.includes("The video is playing muted because your browser blocked autoplay with sound.")', 'user can enable sound after muted autoplay');
  await video.wait('Number(document.querySelector("[aria-label=\\"Video progress\\"]").getAttribute("aria-valuenow")) > 0', 'YouTube progress updates');
  assert.equal(await video.evaluate('Array.from(document.querySelectorAll("button")).some(b => b.textContent.includes("Continue to Exam"))'), false, 'no Continue button is present during playback');
  await video.wait('location.pathname === "/exam" && !!document.querySelector("#active-question")', 'automatic navigation after YouTube completion', 10000);
  assert.equal(requests.filter((entry) => entry.case === 'video' && entry.path === '/api/exam/preflight/rules-accepted').length, 1, 'server-side rules acceptance happens exactly once');
  await video.click('Submit the Exam'); await video.click('Confirm Submission');
  await video.wait('document.body.innerText.includes("Exam Completed Successfully")', 'video case complete');
  console.log('PASS: YouTube errors block navigation, muted autoplay fallback starts without a click, sound can be enabled, and seek-ahead remains blocked.');

  const videoGesture = await page('video-gesture', true);
  await enterExam(videoGesture, true);
  await videoGesture.wait('document.body.innerText.includes("Your browser blocked automatic playback.") && Array.from(document.querySelectorAll("button")).some(button => button.textContent.includes("Start video with sound"))', 'interaction prompt when muted autoplay is also blocked');
  await videoGesture.click('Start video with sound');
  await videoGesture.wait('Number(document.querySelector("[aria-label=\\"Video progress\\"]").getAttribute("aria-valuenow")) > 0', 'manual fallback starts the blocked video');
  await videoGesture.wait('location.pathname === "/exam" && !!document.querySelector("#active-question")', 'manual fallback video completion advances to exam', 10000);
  console.log('PASS: when both autoplay attempts are blocked, the page clearly prompts for interaction and preserves the completion gate.');

  const videoAuto = await page('video-auto', true);
  await enterExam(videoAuto, true);
  assert.equal(await videoAuto.evaluate('window.__smokeYoutubePlayer.muted'), false, 'autoplay uses sound when browser policy allows it');
  if (await videoAuto.evaluate('location.pathname === "/proctoring-rules"')) {
    await videoAuto.wait('Number(document.querySelector("[aria-label=\\"Video progress\\"]").getAttribute("aria-valuenow")) > 0 && !document.querySelector(".proctoring-video-play")', 'automatic playback with sound');
    await videoAuto.wait('location.pathname === "/exam" && !!document.querySelector("#active-question")', 'automatically played video completes and opens exam', 20000);
  } else {
    assert.equal(await videoAuto.evaluate('location.pathname === "/exam" && !!document.querySelector("#active-question")'), true, 'automatic video completion advances to the exam');
  }
  console.log('PASS: video autoplays with sound when permitted and the exam gate still waits for completion.');
  }

  assert.deepEqual(exceptions, [], 'browser must not throw JavaScript exceptions');
  assert.deepEqual(dialogs.filter((type) => type !== 'beforeunload'), [], 'no unexpected dialogs');
  console.log('LIMIT: API/database behavior uses an isolated fixture; face recognition, Safari/Firefox, uploaded video codecs, real camera hardware and a physical microphone require a staging/manual run.');
} catch (error) {
  console.error(error.stack); console.error('Recent fixture requests:', JSON.stringify(requests.slice(-12))); process.exitCode = 1;
} finally {
  socket?.close();
  if (chrome && chrome.exitCode === null) { chrome.kill(); await new Promise((resolve) => { chrome.once('exit', resolve); setTimeout(resolve, 3000); }); }
  await new Promise((resolve) => server.close(resolve));
  const resolvedProfile = path.resolve(profile);
  if (path.dirname(resolvedProfile) === path.resolve(os.tmpdir()) && path.basename(resolvedProfile).startsWith('gtst-browser-flow-')) await rm(resolvedProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
