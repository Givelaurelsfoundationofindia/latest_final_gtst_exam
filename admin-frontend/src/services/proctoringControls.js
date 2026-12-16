import { apiGet, apiPost, apiPut, apiPatch } from './apiClient.js';

function buildQs(params = {}) {
  const qs = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '' && v !== 'all') {
      qs.set(k, String(v));
    }
  });
  const s = qs.toString();
  return s ? `?${s}` : '';
}

export function warnStudentSession(sessionId, payload) {
  return apiPost(`/api/admin/proctoring/sessions/${encodeURIComponent(sessionId)}/warn`, payload);
}

export function pauseStudentSession(sessionId, payload) {
  return apiPost(`/api/admin/proctoring/sessions/${encodeURIComponent(sessionId)}/pause`, payload);
}

export function resumeStudentSession(sessionId, payload = {}) {
  return apiPost(`/api/admin/proctoring/sessions/${encodeURIComponent(sessionId)}/resume`, payload);
}

export function forceSubmitStudentSession(sessionId, payload) {
  return apiPost(`/api/admin/proctoring/sessions/${encodeURIComponent(sessionId)}/force-submit`, payload);
}

export function terminateStudentSession(sessionId, payload) {
  return apiPost(`/api/admin/proctoring/sessions/${encodeURIComponent(sessionId)}/terminate`, payload);
}

export function fetchProctoringPolicy(examId) {
  return apiGet(`/api/admin/proctoring/policies${buildQs({ examId })}`);
}

export function updateProctoringPolicy(payload) {
  return apiPut('/api/admin/proctoring/policies', payload);
}

export function fetchProctoringAlerts(params = {}) {
  return apiGet(`/api/admin/proctoring/alerts${buildQs(params)}`);
}

export function updateProctoringAlert(alertId, status) {
  return apiPatch(`/api/admin/proctoring/alerts/${encodeURIComponent(alertId)}`, { status });
}

export function fetchProctoringActions(params = {}) {
  return apiGet(`/api/admin/proctoring/actions${buildQs(params)}`);
}

export function fetchProctoringEvidence(params = {}) {
  return apiGet(`/api/admin/proctoring/evidence${buildQs(params)}`);
}

