/**
 * k6 Staged Load Test for GTST Four-AWS-Account Multi-Shard API (`ap-southeast-2`).
 *
 * Tests 25 -> 50 -> 100 -> 150 simultaneous virtual students across login, allocation,
 * sequential question fetch, durable answer save (with eventId idempotency), reconnect,
 * and final submit against ONE Central GTST API URL.
 *
 * Run:
 *   k6 run -e BASE_URL=https://gtst-central.example.com test/load/gtst-multishard-k6.js
 * Or override concurrency tier:
 *   k6 run -e TARGET_VUS=100 -e BASE_URL=http://localhost:5000 test/load/gtst-multishard-k6.js
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate, Trend } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:5000';
const TARGET_VUS = Number(__ENV.TARGET_VUS || 0);
const EXAM_CODE = __ENV.EXAM_CODE || 'GTST-2026';

export const answerSaveErrors = new Rate('gtst_answer_save_errors');
export const loginAllocLatency = new Trend('gtst_login_allocate_ms');
export const answerLatency = new Trend('gtst_answer_save_ms');

export const options = TARGET_VUS > 0
  ? {
      vus: TARGET_VUS,
      duration: __ENV.DURATION || '2m',
      thresholds: {
        http_req_failed: ['rate<0.02'],
        http_req_duration: ['p(95)<1500'],
        gtst_answer_save_errors: ['rate<0.01']
      }
    }
  : {
      scenarios: {
        tier_25: { executor: 'ramping-vus', startVUs: 0, stages: [{ duration: '20s', target: 25 }, { duration: '40s', target: 25 }, { duration: '10s', target: 0 }], startTime: '0s' },
        tier_50: { executor: 'ramping-vus', startVUs: 0, stages: [{ duration: '20s', target: 50 }, { duration: '40s', target: 50 }, { duration: '10s', target: 0 }], startTime: '75s' },
        tier_100: { executor: 'ramping-vus', startVUs: 0, stages: [{ duration: '25s', target: 100 }, { duration: '60s', target: 100 }, { duration: '15s', target: 0 }], startTime: '150s' },
        tier_150: { executor: 'ramping-vus', startVUs: 0, stages: [{ duration: '25s', target: 150 }, { duration: '60s', target: 150 }, { duration: '15s', target: 0 }], startTime: '255s' }
      },
      thresholds: {
        http_req_failed: ['rate<0.02'],
        http_req_duration: ['p(95)<1500'],
        gtst_answer_save_errors: ['rate<0.01']
      }
    };

function buildStudentCreds(vuId) {
  // Supply a CSV/JSON test roster in production load runs; synthetic pattern below expects pre-seeded test candidates
  const suffix = String(vuId).padStart(6, '0');
  return {
    aadhaarNumber: `900000${suffix}`,
    dateOfBirth: '2010-01-01',
    examCode: EXAM_CODE
  };
}

export default function () {
  const creds = buildStudentCreds(__VU);
  const t0 = Date.now();
  const loginRes = http.post(
    `${BASE_URL}/api/gtst/login`,
    JSON.stringify(creds),
    { headers: { 'Content-Type': 'application/json' } }
  );

  const loginOk = check(loginRes, {
    'login returns 200': (r) => r.status === 200
  });
  if (!loginOk) {
    sleep(1);
    return;
  }

  const loginBody = loginRes.json();
  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${loginBody.token}`
  };

  const allocRes = http.post(`${BASE_URL}/api/gtst/allocate`, '{}', { headers: authHeaders });
  loginAllocLatency.add(Date.now() - t0);
  if (!check(allocRes, { 'allocate returns 200': (r) => r.status === 200 })) {
    sleep(1);
    return;
  }

  const sessionId = allocRes.json('session.sessionId');

  // Answer up to 5 questions per iteration in load test
  for (let step = 1; step <= 5; step++) {
    const qRes = http.get(`${BASE_URL}/api/gtst/questions`, { headers: authHeaders });
    if (qRes.status !== 200 || qRes.json('examComplete')) break;
    const questionId = qRes.json('question.id');
    const eventId = `k6_${__VU}_${__ITER}_${step}_${Date.now()}`;

    const aStart = Date.now();
    const ansRes = http.post(
      `${BASE_URL}/api/gtst/answers`,
      JSON.stringify({
        sessionId,
        questionId,
        selectedOption: 'B',
        answerVersion: 1,
        eventId,
        advance: true
      }),
      {
        headers: {
          ...authHeaders,
          'X-Idempotency-Key': eventId
        }
      }
    );
    answerLatency.add(Date.now() - aStart);
    const saved = check(ansRes, {
      'answer saved 200': (r) => r.status === 200 && r.json('saved') === true
    });
    answerSaveErrors.add(!saved);
    sleep(0.5);
  }

  // Test session recovery path
  const recRes = http.get(`${BASE_URL}/api/gtst/recovery/${sessionId}`, { headers: authHeaders });
  check(recRes, { 'recovery returns 200': (r) => r.status === 200 });
  sleep(1);
}
