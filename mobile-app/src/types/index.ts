export type OptionLetter = 'A' | 'B' | 'C' | 'D';

export interface Student {
  registrationId: string;
  hallTicketNumber?: string | null;
  name: string;
  class: string | number;
  examName?: string;
  examDate?: string | null;
}

export interface Branding {
  examName: string;
  logoUrl: string | null;
  updatedAt?: string | null;
}

export interface ExamInfo {
  id: string;
  examCode?: string;
  examName: string;
  examDate?: string | null;
  secondsPerQuestion: number;
  totalQuestions: number;
  totalMarks: number;
  totalDurationSeconds: number;
}

export interface SubjectSummary {
  subjectId: string;
  subjectKey: string;
  subjectName: string;
  displayOrder: number;
  subjectIndex?: number;
  questionCount: number;
  totalMarks: number;
  durationSeconds: number;
}

export interface ExamSettings {
  cameraRequired: boolean;
  photoCaptureEnabled: boolean;
  microphoneRequired: boolean;
  fullscreenRequired: boolean;
  proctoringEnabled: boolean;
  faceDetectionEnabled: boolean;
  videoRequired: boolean;
  networkMonitoringEnabled: boolean;
  tabSwitchMonitoringEnabled: boolean;
}

export interface ProctoringRule {
  id?: string;
  text: string;
}

export interface MockVideo {
  id: string;
  title: string;
  description?: string | null;
  fileName?: string;
  fileSize?: number;
  mimeType?: string;
  url: string;
}

export interface ExamTiming {
  examStartAt?: string | null;
  examEndAt?: string | null;
  remainingSeconds: number;
}

export interface WaitingForStart {
  examStartAt: string;
  serverTime: string;
  fetchedAtClientMs: number;
}

export interface RawQuestion {
  id: string;
  questionNumber: number;
  sequenceNumber?: number;
  questionIndex?: number;
  subjectIndex?: number;
  questionText: string;
  passage?: string | null;
  options: Record<OptionLetter, string>;
  marks: number;
  subject?: {
    subjectId: string;
    subjectKey: string;
    subjectName: string;
    questionCount: number;
  };
}

export interface ActiveQuestion {
  id: string;
  questionNumber: number;
  questionText: string;
  passage?: string | null;
  options: string[];
  marks: number;
  subjectId: string;
  subjectKey: string;
  subjectName: string;
  questionCountInSubject: number;
  sequenceNumber?: number;
}

export interface NavigationQuestionItem {
  id: string;
  subjectId: string;
  subjectKey: string;
  subjectName: string;
  subjectIndex: number;
  questionIndex: number;
  questionNumber: number;
  position: number;
  sequenceNumber: number;
  answer: OptionLetter | null;
  answered: boolean;
  visited: boolean;
  locked: boolean;
}

export type DraftStatus = 'idle' | 'saving' | 'saved' | 'pending' | 'error';

export interface ExamResultSummary {
  examName?: string;
  submittedAt: string;
  totalScore: number;
  maxScore: number;
  percentage: number;
  totalQuestions: number;
  correctAnswers: number;
  wrongAnswers: number;
  unanswered: number;
}

export interface ExamCompletionSummary {
  sessionId?: string;
  examName?: string;
  submittedAt?: string;
  totalQuestions?: number;
  attemptedQuestions?: number;
}

export interface ExamResultResponse {
  success: boolean;
  submitted: boolean;
  published: boolean;
  completion?: ExamCompletionSummary;
  result?: ExamResultSummary;
}

export interface PrivacyNotice {
  version: string;
  title: string;
  monitored: string;
  access: string;
  audioPolicy: string;
  retentionPolicy: string;
}

export interface InvigilationMessage {
  id: string;
  conversation_id: string;
  exam_id: string;
  candidate_id: string;
  admin_id?: string | null;
  sender_role: 'ADMIN' | 'STUDENT';
  message_text: string;
  delivery_status: 'SENT' | 'DELIVERED' | 'READ';
  created_at: string;
}

export interface InvigilationCall {
  id: string;
  exam_id: string;
  admin_id?: string | null;
  call_status: 'REQUESTED' | 'ACCEPTED' | 'DECLINED' | 'ACTIVE' | 'ENDED' | 'MISSED' | 'CANCELLED';
  requested_at?: string;
  accepted_at?: string;
}

export type RootStackParamList = {
  Landing: undefined;
  StudentConfirm: undefined;
  StudentDashboard: undefined;
  SystemCheck: undefined;
  ExamProctoringRules: undefined;
  Exam: undefined;
  Summary: undefined;
  Success: undefined;
  Profile: undefined;
  Result: undefined;
};

