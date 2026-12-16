import { apiGet, apiPost, apiUpload } from './apiClient';
import type {
  ExamInfo,
  ExamResultResponse,
  ExamSettings,
  MockVideo,
  NavigationQuestionItem,
  OptionLetter,
  ProctoringRule,
  SubjectSummary,
} from '../types';

export function loginStudent(
  credentials: { aadhaarNumber: string; dateOfBirth: string },
  recoveryToken?: string | null
) {
  return apiPost('/api/exam/auth/login', credentials, recoveryToken);
}

export function sendAuthHeartbeat(token: string) {
  return apiPost('/api/exam/auth/heartbeat', undefined, token);
}

export function logoutStudent(token: string) {
  return apiPost('/api/exam/auth/logout', undefined, token);
}

export function startExamSession(token: string) {
  return apiPost('/api/exam/session/start', undefined, token);
}

export function fetchCurrentQuestion(token: string) {
  return apiGet('/api/exam/current-question', token);
}

export function fetchStudentControlState(token: string) {
  return apiGet('/api/exam/session/control-state', token);
}

export function fetchExamNavigation(
  token: string,
  sessionId: string
): Promise<{
  success: boolean;
  sequential: boolean;
  status: string;
  totalQuestions: number;
  currentPosition: number;
  questions: NavigationQuestionItem[];
}> {
  return apiGet(`/api/exam/navigation?sessionId=${encodeURIComponent(sessionId)}`, token);
}

export function updateExamAnswer(
  token: string,
  payload: {
    sessionId: string;
    questionId: string;
    selectedOption: OptionLetter | null;
    clientSeq?: number;
  }
) {
  return apiPost('/api/exam/answers/draft', payload, token);
}

export function recordProctoringEvent(
  token: string,
  payload: {
    sessionId: string;
    eventType: string;
    eventMessage?: string;
    clientEventId?: string;
    occurredAt?: string;
  }
) {
  return apiPost('/api/exam/proctoring/event', payload, token);
}

export function saveExamAnswer(
  token: string,
  payload: {
    sessionId: string;
    questionId: string;
    selectedOption: OptionLetter | null;
    timeSpentSeconds: number;
    clientMutationId?: string;
  }
) {
  return apiPost('/api/exam/answers', payload, token);
}

export function submitExamSession(token: string, sessionId: string) {
  return apiPost('/api/exam/session/submit', { sessionId }, token);
}

export function fetchMockVideo(token: string): Promise<{ success: boolean; video: MockVideo | null }> {
  return apiGet('/api/exam/mock-video', token);
}

export function fetchExamInfo(
  token: string
): Promise<{ success: boolean; exam: ExamInfo; subjects: SubjectSummary[] }> {
  return apiGet('/api/exam/info', token);
}

export function fetchExamSettings(token: string): Promise<{ success: boolean; settings: ExamSettings }> {
  return apiGet('/api/exam/settings', token);
}

export function fetchProctoringRules(token: string): Promise<{ success: boolean; rules: ProctoringRule[] }> {
  return apiGet('/api/exam/rules', token);
}

export function recordPresence(token: string, stage: 'SYSTEM_CHECK' | 'RULES' | 'IN_EXAM') {
  return apiPost('/api/exam/presence', { stage }, token);
}

export function submitSystemCheck(
  token: string,
  checks: {
    camera: boolean;
    microphone: boolean;
    fullscreen: boolean;
    fullscreenSupported: boolean;
    face: boolean;
    faceSupported?: boolean;
    screenShare: boolean;
    screenShareSupported: boolean;
  }
) {
  return apiPost('/api/exam/preflight/system-check', checks, token);
}

export function acceptProctoringRules(token: string) {
  return apiPost('/api/exam/preflight/rules-accepted', undefined, token);
}

export function fetchMyResult(token: string): Promise<ExamResultResponse> {
  return apiGet('/api/exam/result', token);
}

export function uploadSystemCheckScreenshot(token: string, photoUri: string) {
  const formData = new FormData();
  formData.append('screenshot', {
    uri: photoUri,
    name: 'system-check.jpg',
    type: 'image/jpeg',
  } as any);
  return apiUpload('/api/exam/system-check/screenshot', formData, token);
}

