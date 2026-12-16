export type SubView = 'overview' | 'grid' | 'individual' | 'communication' | 'security' | 'history';
export type StreamViewMode = 'camera' | 'screen' | 'both';
export type InterventionType = 'WARN' | 'PAUSE' | 'RESUME' | 'FORCE_SUBMIT' | 'TERMINATE';
export type SfuTrackKind = 'camera' | 'screen';
export type StudentTrackLifecycleState = 'IDLE' | 'CONNECTING' | 'CONNECTED' | 'RECOVERING' | 'FAILED' | 'OFFLINE';

export interface ExamOption {
  id: string;
  examCode: string;
  examName: string;
  status: string;
  classes: Array<string | { id?: string; classKey?: string; className?: string }>;
  slot?: { slotKey: string; slotLabel: string };
}

export interface DashboardStats {
  totalEligible: number;
  videoConnected: number;
  cameraDisconnected: number;
  currentlyWriting: number;
  submitted: number;
  pendingActivityAlerts: number;
  activeAudioCalls: number;
  screenSharingActive?: number;
  screenSharingUnavailable?: number;
  screenShareInterrupted?: number;
  desktopStudents?: number;
  mobileBrowserStudents?: number;
  androidAppStudents?: number;
}

export interface ActiveCallSummary {
  id: string;
  candidate_id?: string;
  call_status: string;
  requested_at?: string;
  accepted_at?: string;
}

export interface PublishedTrackMeta {
  kind: string;
  trackName: string;
  mid?: string | null;
  publishedAt?: string | null;
}

export interface RosterStudent {
  candidateId: string;
  registrationId: string;
  fullName: string;
  studentClass: string;
  hallTicketNumber: string | null;
  examId: string;
  examSessionId: string | null;
  examStatus: string;
  presenceStage: string;
  warningCount: number;
  pendingAlerts: number;
  slotKey: string;
  slotLabel: string;
  liveSessionId?: string | null;
  roomId?: string | null;
  roomName: string | null;
  livekitIdentity: string;
  sfuProvider?: string;
  sfuConnected?: boolean;
  publishedTracks?: Record<string, PublishedTrackMeta>;
  connectionStatus: string;
  rawConnectionStatus?: string;
  cameraStatus: string;
  screenShareStatus?: string;
  screenSharePermission?: string;
  screenShareStartedAt?: string | null;
  screenShareEndedAt?: string | null;
  screenShareInterruptions?: number;
  connectionQuality?: string;
  deviceInfo?: { deviceType?: string; platform?: string; mobile?: boolean } | null;
  browserInfo?: { name?: string; os?: string; displaySurface?: string; screenShareSupported?: boolean } | null;
  monitoringPlatform?: 'DESKTOP_WEB' | 'MOBILE_BROWSER' | 'ANDROID_APP' | string;
  microphoneStatus?: string;
  browserCapabilities?: {
    getUserMedia?: boolean;
    getDisplayMedia?: boolean;
    visibilityState?: boolean;
    fullscreenEnabled?: boolean;
    secureContext?: boolean;
  } | null;
  micPermissionStatus: string;
  lastHeartbeatAt: string | null;
  stateVersion?: number;
  riskScore?: number;
  riskLevel?: string;
  openRiskAlerts?: number;
  activeCall: ActiveCallSummary | null;
}

export interface PerStudentMediaState {
  candidateId: string;
  cameraStream?: MediaStream;
  screenStream?: MediaStream;
  cameraState: StudentTrackLifecycleState;
  screenState: StudentTrackLifecycleState;
  overallState: StudentTrackLifecycleState;
  retryCount: number;
  nextRetryAt: number | null;
  lastError: string | null;
  cameraMid?: string | null;
  screenMid?: string | null;
  lastSubscribedAt: number | null;
  lastFrameAt: number | null;
}

export type SfuDiagnosticEventType =
  | 'STUDENT_JOINED'
  | 'SFU_CONNECTED'
  | 'CAMERA_SUBSCRIBED'
  | 'SCREEN_SUBSCRIBED'
  | 'SUBSCRIPTION_FAILED'
  | 'TRACK_ENDED'
  | 'RECONNECT_STARTED'
  | 'RECONNECT_SUCCESSFUL'
  | 'STUDENT_DISCONNECTED'
  | 'DUPLICATE_SUBSCRIPTION_PREVENTED'
  | 'STALE_PUBLICATION_DETECTED';

export interface SfuDiagnosticEntry {
  id: string;
  timestamp: string;
  eventType: SfuDiagnosticEventType;
  studentId: string | null;
  sessionId: string | null;
  publicationId: string | null;
  connectionState: string;
  detail?: string;
}

export interface MediaStoreMetrics {
  adminSfuStatus: 'DISCONNECTED' | 'CONNECTING' | 'CONNECTED' | 'RECONNECTING' | 'FAILED';
  adminSessionId: string;
  activeVideoSlots: number;
  maxVideoSlots: number;
  activeStudentsCount: number;
  capacityReached: boolean;
  lastSyncSeq: number;
}

export interface InvigilationEventItem {
  id: string;
  event_type: string;
  actor_role: string;
  details?: Record<string, unknown>;
  created_at: string;
}

export interface ChatMessage {
  id: string;
  sender_role: string;
  message_text: string;
  delivery_status: string;
  created_at: string;
}

export interface CallHistoryItem {
  id: string;
  candidate_id: string;
  call_status: string;
  ended_by?: string | null;
  requested_at: string;
  accepted_at?: string | null;
  ended_at?: string | null;
  duration_seconds?: number | null;
  reason?: string | null;
}

export interface ActivityHistoryItem {
  id: string;
  action_type: string;
  reason?: string | null;
  created_at: string;
  candidate?: { full_name?: string; registration_id?: string; student_class?: string } | null;
  admin?: { name?: string; email?: string } | null;
}

export function formatTimestamp(iso?: string | null): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return String(iso);
  }
}

export function getScreenBadgeMeta(status?: string, platform?: string) {
  if (platform === 'MOBILE_BROWSER' || status === 'UNAVAILABLE') {
    return {
      label: 'Screen N/A (Mobile)',
      cls: 'bg-slate-100 text-slate-600 border border-slate-200',
      chipCls: 'bg-slate-600/90 text-slate-100'
    };
  }
  switch (status) {
    case 'ACTIVE':
      return {
        label: 'Screen Shared',
        cls: 'bg-sky-100 text-sky-800 border border-sky-200',
        chipCls: 'bg-sky-600 text-white'
      };
    case 'INTERRUPTED':
      return {
        label: 'Screen Interrupted',
        cls: 'bg-red-100 text-red-800 border border-red-200',
        chipCls: 'bg-red-600 text-white'
      };
    case 'DENIED':
      return {
        label: 'Screen Denied',
        cls: 'bg-amber-100 text-amber-800 border border-amber-200',
        chipCls: 'bg-amber-600 text-white'
      };
    case 'STOPPED':
    case 'ERROR':
      return {
        label: 'Screen Stopped',
        cls: 'bg-rose-100 text-rose-800 border border-rose-200',
        chipCls: 'bg-rose-600 text-white'
      };
    default:
      return {
        label: 'Screen Pending',
        cls: 'bg-slate-100 text-slate-600 border border-slate-200',
        chipCls: 'bg-slate-700/90 text-slate-200'
      };
  }
}

export function getPlatformBadgeMeta(platform?: string, deviceInfo?: { deviceType?: string } | null) {
  if (platform === 'ANDROID_APP' || deviceInfo?.deviceType === 'android-app') {
    return {
      key: 'ANDROID_APP',
      label: 'Android App',
      capabilitySummary: 'Camera + Native Screen',
      cls: 'bg-violet-100 text-violet-800 border border-violet-200',
      chipCls: 'bg-violet-600 text-white'
    };
  }
  if (platform === 'MOBILE_BROWSER' || deviceInfo?.deviceType === 'mobile') {
    return {
      key: 'MOBILE_BROWSER',
      label: 'Mobile Browser',
      capabilitySummary: 'Camera Only • Screen N/A',
      cls: 'bg-sky-100 text-sky-800 border border-sky-200',
      chipCls: 'bg-sky-600 text-white'
    };
  }
  return {
    key: 'DESKTOP_WEB',
    label: 'Desktop',
    capabilitySummary: 'Camera + Screen Share',
    cls: 'bg-slate-100 text-slate-700 border border-slate-200',
    chipCls: 'bg-slate-800/90 text-slate-100'
  };
}

export function getMicrophoneBadgeMeta(status?: string) {
  switch (status) {
    case 'ACTIVE':
      return { label: 'Mic Active', cls: 'bg-emerald-50 text-emerald-700 border border-emerald-200' };
    case 'MUTED':
      return { label: 'Mic Muted', cls: 'bg-amber-50 text-amber-800 border border-amber-200' };
    case 'DENIED':
    case 'NO_SIGNAL':
      return { label: status === 'DENIED' ? 'Mic Denied' : 'Mic No Signal', cls: 'bg-red-50 text-red-700 border border-red-200' };
    case 'UNAVAILABLE':
      return { label: 'Mic N/A', cls: 'bg-slate-100 text-slate-600 border border-slate-200' };
    default:
      return { label: 'Mic Pending', cls: 'bg-slate-50 text-slate-500 border border-slate-200' };
  }
}
