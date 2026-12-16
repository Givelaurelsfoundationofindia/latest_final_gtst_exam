import { apiGet, apiPost, apiUpload } from '../components/utils/api.js';

export const MULTI_SHARD_ENABLED = import.meta.env?.VITE_MULTI_SHARD_ENABLED === 'true';

const inFlightExamReads = new Map();

function fetchExamReadOnce(path, token) {
  const key = JSON.stringify([token || '', path]);
  const existing = inFlightExamReads.get(key);
  if (existing) return existing;

  const request = apiGet(path, token);
  inFlightExamReads.set(key, request);
  const clear = () => {
    if (inFlightExamReads.get(key) === request) inFlightExamReads.delete(key);
  };
  request.then(clear, clear);
  return request;
}

export function generateEventId(prefix = 'evt') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

// =====================================================================
// Central Multi-Shard GTST API (/api/gtst/*)
// =====================================================================

export function loginCentralGtst(credentials, recoveryToken = null) {
  return apiPost('/api/gtst/login', credentials, recoveryToken, { maxRetries: 0 });
}

export function allocateCentralSession(token, body = {}) {
  return apiPost('/api/gtst/allocate', body, token, {
    idempotencyKey: body?.idempotencyKey || undefined
  });
}

export function fetchCentralSessionState(token, sessionId) {
  return apiGet(`/api/gtst/session/${encodeURIComponent(sessionId)}`, token);
}

export function recoverCentralSession(token, sessionId) {
  return apiGet(`/api/gtst/recovery/${encodeURIComponent(sessionId)}`, token);
}

export function reconnectCentralSession(token, sessionId = null) {
  return apiPost(
    '/api/gtst/reconnect',
    sessionId ? { sessionId } : {},
    token,
    { idempotencyKey: generateEventId('reconn') }
  );
}

export function fetchCentralQuestions(token) {
  return apiGet('/api/gtst/questions', token);
}

export function heartbeatCentralSession(token) {
  return apiPost('/api/gtst/heartbeat', undefined, token);
}

export function saveCentralAnswer(token, { sessionId, questionId, selectedOption, answerVersion = 1, eventId, advance = false }) {
  const effectiveEventId = eventId || generateEventId(advance ? 'adv' : 'dft');
  return apiPost(
    '/api/gtst/answers',
    {
      sessionId,
      questionId,
      selectedOption,
      answerVersion,
      eventId: effectiveEventId,
      clientRequestId: effectiveEventId,
      eventType: advance ? 'ANSWER_SAVE_AND_ADVANCE' : 'ANSWER_DRAFT_SAVE',
      advance
    },
    token,
    { idempotencyKey: effectiveEventId }
  );
}

export function fetchCentralAnswers(token, sessionId) {
  return apiGet(`/api/gtst/answers/${encodeURIComponent(sessionId)}`, token);
}

export function submitCentralExam(token, sessionId, idempotencyKey = null) {
  const key = idempotencyKey || `submit_${sessionId}`;
  return apiPost('/api/gtst/submit', { sessionId }, token, { idempotencyKey: key });
}

export function fetchCentralResults(token, studentId) {
  return fetchExamReadOnce(`/api/gtst/results/${encodeURIComponent(studentId)}`, token);
}

// =====================================================================
// Unified Student Examination Service (compatible with both single-node
// /api/exam/* and multi-account /api/gtst/* central gateway)
// =====================================================================

export function startExamSession(token) {
  if (MULTI_SHARD_ENABLED) {
    return allocateCentralSession(token);
  }
  return apiPost('/api/exam/session/start', undefined, token);
}

export function fetchCurrentQuestion(token) {
  if (MULTI_SHARD_ENABLED) {
    return fetchCentralQuestions(token);
  }
  return apiGet('/api/exam/current-question', token);
}

export function fetchStudentControlState(token) {
  return apiGet('/api/exam/session/control-state', token);
}

export function fetchExamNavigation(token, sessionId) {
  return apiGet(`/api/exam/navigation?sessionId=${encodeURIComponent(sessionId)}`, token);
}

export function updateExamAnswer(token, payload) {
  const eventId = payload.eventId || generateEventId('dft');
  if (MULTI_SHARD_ENABLED) {
    return saveCentralAnswer(token, {
      sessionId: payload.sessionId,
      questionId: payload.questionId,
      selectedOption: payload.selectedOption,
      answerVersion: payload.answerVersion || payload.clientSeq || 1,
      eventId,
      advance: false
    });
  }
  return apiPost('/api/exam/answers/draft', payload, token, { idempotencyKey: eventId });
}

export function recordProctoringEvent(token, { sessionId, eventType, eventMessage, clientEventId, occurredAt }) {
  return apiPost(
    '/api/exam/proctoring/event',
    { sessionId, eventType, eventMessage, clientEventId, occurredAt },
    token,
    { idempotencyKey: clientEventId || undefined }
  );
}

export function saveExamAnswer(token, { sessionId, questionId, selectedOption, timeSpentSeconds, clientMutationId, answerVersion }) {
  const mutationId = clientMutationId || generateEventId('adv');
  if (MULTI_SHARD_ENABLED) {
    return saveCentralAnswer(token, {
      sessionId,
      questionId,
      selectedOption,
      answerVersion: answerVersion || 1,
      eventId: mutationId,
      advance: true
    });
  }
  return apiPost(
    '/api/exam/answers',
    { sessionId, questionId, selectedOption, timeSpentSeconds, clientMutationId: mutationId },
    token,
    { idempotencyKey: mutationId }
  );
}

export function submitExamSession(token, sessionId) {
  if (MULTI_SHARD_ENABLED) {
    return submitCentralExam(token, sessionId, `submit_${sessionId}`);
  }
  return apiPost('/api/exam/session/submit', { sessionId }, token, { idempotencyKey: `submit_${sessionId}` });
}

export function fetchMockVideo(token) {
  return apiGet('/api/exam/mock-video', token);
}

export function fetchExamInfo(token) {
  return fetchExamReadOnce('/api/exam/info', token);
}

export function fetchExamSettings(token) {
  return apiGet('/api/exam/settings', token);
}

export function fetchProctoringRules(token) {
  return apiGet('/api/exam/rules', token);
}

export function recordPresence(token, stage) {
  return apiPost('/api/exam/presence', { stage }, token);
}

export function submitSystemCheck(token, checks) {
  return apiPost('/api/exam/preflight/system-check', checks, token);
}

export function acceptProctoringRules(token) {
  return apiPost('/api/exam/preflight/rules-accepted', undefined, token);
}

export function fetchMyResult(token, studentId = null) {
  if (MULTI_SHARD_ENABLED && studentId) {
    return fetchCentralResults(token, studentId);
  }
  return fetchExamReadOnce('/api/exam/result', token);
}

export function uploadSystemCheckScreenshot(token, blob) {
  const formData = new FormData();
  formData.append('screenshot', blob, 'system-check.jpg');
  return apiUpload('/api/exam/system-check/screenshot', formData, token);
}
