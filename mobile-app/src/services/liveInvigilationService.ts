import { apiGet, apiPost } from './apiClient';
import type { InvigilationCall, InvigilationMessage, PrivacyNotice } from '../types';

export function fetchLiveInvigilationConfig(): Promise<{
  success: boolean;
  enabled: boolean;
  configured: boolean;
  sfuProvider?: string;
  privacyNotice?: PrivacyNotice;
}> {
  return apiGet('/api/live-invigilation/config');
}

export function requestStudentVideoToken(token: string, payload: Record<string, unknown> = {}) {
  return apiPost('/api/live-invigilation/sessions/token', payload, token);
}

export function joinLiveInvigilationSession(token: string, payload: Record<string, unknown> = {}) {
  return apiPost('/api/live-invigilation/sessions/join', payload, token);
}

export function updateLiveInvigilationStatus(token: string, payload: Record<string, unknown> = {}) {
  return apiPost('/api/live-invigilation/sessions/status', payload, token);
}

export function leaveLiveInvigilationSession(token: string, payload: Record<string, unknown> = {}) {
  return apiPost('/api/live-invigilation/sessions/leave', payload, token);
}

export function reportScreenShareEvent(token: string, payload: Record<string, unknown> = {}) {
  return apiPost('/api/live-invigilation/screen-share/event', payload, token);
}

export function fetchStudentInvigilationInbox(token: string): Promise<{
  success: boolean;
  conversationExists: boolean;
  conversationId: string | null;
  messages: InvigilationMessage[];
  activeCall: InvigilationCall | null;
}> {
  return apiGet('/api/live-invigilation/inbox', token);
}

export function replyToInvigilationMessage(
  token: string,
  payload: { messageText: string; clientMessageId?: string }
) {
  return apiPost('/api/live-invigilation/messages/reply', payload, token);
}

export function acceptInvigilationAudioCall(token: string, callId: string) {
  return apiPost(`/api/live-invigilation/calls/${encodeURIComponent(callId)}/accept`, {}, token);
}

export function declineInvigilationAudioCall(
  token: string,
  callId: string,
  payload: Record<string, unknown> = {}
) {
  return apiPost(`/api/live-invigilation/calls/${encodeURIComponent(callId)}/decline`, payload, token);
}

export function endInvigilationAudioCall(token: string, callId: string) {
  return apiPost(`/api/live-invigilation/calls/${encodeURIComponent(callId)}/end`, {}, token);
}

