import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apiGet,
  apiPost,
  API_BASE_URL
} from '../src/components/utils/api.js';
import {
  generateEventId,
  loginCentralGtst,
  heartbeatCentralSession,
  allocateCentralSession,
  recoverCentralSession,
  reconnectCentralSession,
  fetchCentralQuestions,
  saveCentralAnswer,
  submitCentralExam,
  fetchCentralResults,
  fetchExamInfo,
  fetchMyResult
} from '../src/services/examService.js';

function setupEnv(t) {
  t.mock.method(globalThis, 'fetch');
  const origWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: { protocol: 'https:', hostname: 'exam.gtst.in' } }
  });
  t.after(() => {
    if (origWin) Object.defineProperty(globalThis, 'window', origWin);
    else delete globalThis.window;
  });
}

test('Central GTST service attaches Bearer token, X-Idempotency-Key, monotonic answerVersion, and retries transient 502s cleanly', async (t) => {
  setupEnv(t);
  let attempts = 0;
  const calls = [];

  globalThis.fetch.mock.mockImplementation(async (url, init = {}) => {
    calls.push({
      url: String(url),
      method: init.method || 'GET',
      auth: init.headers?.Authorization,
      idempKey: init.headers?.['X-Idempotency-Key'] || null,
      body: init.body ? JSON.parse(init.body) : null
    });
    attempts += 1;
    // Simulate transient 502 on first idempotent saveCentralAnswer attempt -> automatic backoff retry succeeds
    if (String(url).endsWith('/api/gtst/answers') && attempts === 4) {
      return new Response(JSON.stringify({ message: 'Bad Gateway' }), { status: 502 });
    }
    return new Response(JSON.stringify({ success: true, saved: true }), { status: 200 });
  });

  await loginCentralGtst({ aadhaarNumber: '200000000001', dateOfBirth: '2010-05-12' });
  await allocateCentralSession('stu-jwt', { idempotencyKey: 'alloc-1' });
  await fetchCentralQuestions('stu-jwt');
  const saveRes = await saveCentralAnswer('stu-jwt', {
    sessionId: 'sess-1',
    questionId: 'q-1',
    selectedOption: 'B',
    answerVersion: 3,
    eventId: 'evt-q1-v3',
    advance: true
  });
  await recoverCentralSession('stu-jwt', 'sess-1');
  await reconnectCentralSession('stu-jwt', 'sess-1');
  await submitCentralExam('stu-jwt', 'sess-1');
  await fetchCentralResults('stu-jwt', 'REG-1');
  await heartbeatCentralSession('stu-jwt');

  assert.equal(saveRes.saved, true);
  // Expect 10 total HTTP fetches (1 login + 1 allocate + 1 questions + 2 answers [502->200] + 1 recovery + 1 reconnect + 1 submit + 1 results + 1 heartbeat)
  assert.equal(calls.length, 10);
  assert.equal(calls[0].url, '/api/gtst/login');
  assert.equal(calls[1].idempKey, 'alloc-1');
  assert.equal(calls[2].url, '/api/gtst/questions');
  assert.equal(calls[3].idempKey, 'evt-q1-v3');
  assert.equal(calls[4].idempKey, 'evt-q1-v3');
  assert.equal(calls[4].body.answerVersion, 3);
  assert.equal(calls[4].body.clientRequestId, 'evt-q1-v3');
  assert.equal(calls[4].body.eventType, 'ANSWER_SAVE_AND_ADVANCE');
  assert.equal(calls[5].url, '/api/gtst/recovery/sess-1');
  assert.equal(calls[6].url, '/api/gtst/reconnect');
  assert.equal(calls[7].idempKey, 'submit_sess-1');
  assert.equal(calls[8].url, '/api/gtst/results/REG-1');
  assert.equal(calls[9].url, '/api/gtst/heartbeat');
  assert.ok(generateEventId('gtst').startsWith('gtst_'));
  assert.equal(typeof API_BASE_URL, 'string');
  assert.equal(typeof apiGet, 'function');
  assert.equal(typeof apiPost, 'function');
});

test('student exam info and result reads share concurrent requests without caching settled data', async (t) => {
  setupEnv(t);
  const calls = [];
  globalThis.fetch.mock.mockImplementation(async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ success: true, subjects: [], submitted: false }), { status: 200 });
  });

  await Promise.all([
    fetchExamInfo('student-token'),
    fetchExamInfo('student-token')
  ]);
  assert.equal(calls.filter((url) => url.endsWith('/api/exam/info')).length, 1);

  await fetchExamInfo('student-token');
  assert.equal(calls.filter((url) => url.endsWith('/api/exam/info')).length, 2, 'settled exam info is fetched fresh');

  await Promise.all([
    fetchMyResult('student-token'),
    fetchMyResult('student-token')
  ]);
  assert.equal(calls.filter((url) => url.endsWith('/api/exam/result')).length, 1);
});
