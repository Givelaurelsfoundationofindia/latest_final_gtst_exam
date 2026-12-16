import { apiGet, apiPost, apiPut } from '../components/utils/api.js';

export function fetchLiveInvigilationConfig() {
  return apiGet('/api/live-invigilation/config');
}

export function requestStudentVideoToken(token, payload = {}) {
  return apiPost('/api/live-invigilation/sessions/token', payload, token);
}

export function createStudentSfuSession(token, payload = {}) {
  return apiPost('/api/live-invigilation/sfu/session', payload, token);
}

export function fetchStudentSfuStatus(token) {
  return apiGet('/api/live-invigilation/sfu/session/status', token);
}

export function publishStudentSfuTracks(token, payload = {}) {
  return apiPost('/api/live-invigilation/sfu/tracks/publish', payload, token);
}

export function renegotiateStudentSfuSession(token, payload = {}) {
  return apiPut('/api/live-invigilation/sfu/renegotiate', payload, token);
}

export function closeStudentSfuTracks(token, payload = {}) {
  return apiPut('/api/live-invigilation/sfu/tracks/close', payload, token);
}

export function subscribeStudentAudioCallTrack(token, payload = {}) {
  return apiPost('/api/live-invigilation/sfu/audio-call/subscribe', payload, token);
}

export function joinLiveInvigilationSession(token, payload = {}) {
  return apiPost('/api/live-invigilation/sessions/join', payload, token);
}

export function updateLiveInvigilationStatus(token, payload = {}) {
  return apiPost('/api/live-invigilation/sessions/status', payload, token);
}

export function leaveLiveInvigilationSession(token, payload = {}) {
  return apiPost('/api/live-invigilation/sessions/leave', payload, token);
}

export function reportScreenShareEvent(token, payload = {}) {
  return apiPost('/api/live-invigilation/screen-share/event', payload, token);
}

export function fetchStudentInvigilationInbox(token) {
  return apiGet('/api/live-invigilation/inbox', token);
}

export function replyToInvigilationMessage(token, payload) {
  return apiPost('/api/live-invigilation/messages/reply', payload, token);
}

export function acceptInvigilationAudioCall(token, callId) {
  return apiPost(`/api/live-invigilation/calls/${encodeURIComponent(callId)}/accept`, {}, token);
}

export function declineInvigilationAudioCall(token, callId, payload = {}) {
  return apiPost(`/api/live-invigilation/calls/${encodeURIComponent(callId)}/decline`, payload, token);
}

export function endInvigilationAudioCall(token, callId) {
  return apiPost(`/api/live-invigilation/calls/${encodeURIComponent(callId)}/end`, {}, token);
}
