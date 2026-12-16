import { apiGet, apiPost, apiPut } from './apiClient.js';

function buildQuery(params = {}) {
  const qs = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '' && value !== 'all') {
      qs.set(key, String(value));
    }
  });
  const str = qs.toString();
  return str ? `?${str}` : '';
}

export function fetchInvigilationConfig() {
  return apiGet('/api/live-invigilation/config');
}

export function fetchInvigilationExams() {
  return apiGet('/api/live-invigilation/exams');
}

export function fetchInvigilationDashboardStats(params = {}) {
  return apiGet(`/api/live-invigilation/dashboard/stats${buildQuery(params)}`);
}

export function fetchInvigilationStudents(params = {}) {
  return apiGet(`/api/live-invigilation/students${buildQuery(params)}`);
}

export function fetchInvigilationStudentDetail(studentId, params = {}) {
  return apiGet(`/api/live-invigilation/students/${encodeURIComponent(studentId)}${buildQuery(params)}`);
}

export function fetchInvigilationStudentEvents(studentId, params = {}) {
  return apiGet(`/api/live-invigilation/students/${encodeURIComponent(studentId)}/events${buildQuery(params)}`);
}

export function requestAdminMonitorTokens(payload) {
  return apiPost('/api/live-invigilation/sessions/admin-token', payload);
}

export function createAdminSfuSession(payload) {
  return apiPost('/api/live-invigilation/sfu/admin/session', payload);
}

export function discoverAdminSfuTracks(params = {}) {
  return apiGet(`/api/live-invigilation/sfu/admin/tracks${buildQuery(params)}`);
}

export function subscribeAdminSfuTracks(payload) {
  return apiPost('/api/live-invigilation/sfu/admin/subscribe', payload);
}

export function renegotiateAdminSfuSession(payload) {
  return apiPut('/api/live-invigilation/sfu/admin/renegotiate', payload);
}

export function closeAdminSfuTracks(payload) {
  return apiPut('/api/live-invigilation/sfu/admin/tracks/close', payload);
}

export function disconnectAdminSfuSession(payload) {
  return apiPost('/api/live-invigilation/sfu/admin/disconnect', payload);
}

export function publishAdminAudioCallTrack(payload) {
  return apiPost('/api/live-invigilation/sfu/admin/audio-call/publish', payload);
}

export function subscribeAdminAudioCallTrack(payload) {
  return apiPost('/api/live-invigilation/sfu/admin/audio-call/subscribe', payload);
}

export function sendInvigilationMessage(payload) {
  return apiPost('/api/live-invigilation/messages', payload);
}

export function fetchInvigilationMessages(studentId, params = {}) {
  return apiGet(`/api/live-invigilation/messages/${encodeURIComponent(studentId)}${buildQuery(params)}`);
}

export function requestInvigilationAudioCall(payload) {
  return apiPost('/api/live-invigilation/calls/request', payload);
}

export function endInvigilationAudioCall(callId) {
  return apiPost(`/api/live-invigilation/calls/${encodeURIComponent(callId)}/end`, {});
}

export function fetchInvigilationCalls(params = {}) {
  return apiGet(`/api/live-invigilation/calls${buildQuery(params)}`);
}

export function fetchInvigilationActivity(params = {}) {
  return apiGet(`/api/live-invigilation/activity${buildQuery(params)}`);
}

export function auditAdminScreenView(payload) {
  return apiPost('/api/live-invigilation/screen-share/view-audit', payload);
}
