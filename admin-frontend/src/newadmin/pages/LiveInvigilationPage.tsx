import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Video,
  Users,
  AlertTriangle,
  MessageSquare,
  PhoneCall,
  PhoneOff,
  Search,
  RefreshCw,
  Eye,
  Send,
  History,
  CheckCircle2,
  Clock,
  ShieldAlert,
  Mic,
  ChevronLeft,
  ChevronRight,
  Activity,
  Monitor,
  Pause,
  Play,
  Ban,
  CheckSquare,
  RotateCcw
} from 'lucide-react';
import {
  createAdminPeerConnection,
  createSerialQueue,
  completeAdminSfuAnswer,
  publishAdminAudioToSfu
} from '../lib/cloudflareAdminSfu';
import {
  fetchInvigilationConfig,
  fetchInvigilationExams,
  fetchInvigilationDashboardStats,
  fetchInvigilationStudents,
  fetchInvigilationStudentDetail,
  fetchInvigilationStudentEvents,
  requestAdminMonitorTokens,
  renegotiateAdminSfuSession,
  publishAdminAudioCallTrack,
  subscribeAdminAudioCallTrack,
  sendInvigilationMessage,
  fetchInvigilationMessages,
  requestInvigilationAudioCall,
  endInvigilationAudioCall,
  fetchInvigilationCalls,
  fetchInvigilationActivity,
  auditAdminScreenView
} from '../../services/liveInvigilation';
import {
  warnStudentSession,
  pauseStudentSession,
  resumeStudentSession,
  forceSubmitStudentSession,
  terminateStudentSession
} from '../../services/proctoringControls';
import { resetCandidateExamAttempt } from '../../services/adminApi';
import { useAdminProctoringSocket } from '../../hooks/useAdminProctoringSocket';
import { ProctoringSecurityPanel } from '../components/ProctoringSecurityPanel';
import {
  InvigilationStoreProvider,
  useInvigilationMediaMetrics,
  useInvigilationStore,
  useRosterStudent,
  useStudentLiveQuality,
  useStudentMedia,
  useVisibleStudentIds
} from '../context/InvigilationStoreContext';
import { StudentMonitoringCard } from '../components/invigilation/StudentMonitoringCard';
import { StudentCameraPlayer } from '../components/invigilation/StudentCameraPlayer';
import { StudentScreenSharePlayer } from '../components/invigilation/StudentScreenSharePlayer';
import { SfuDiagnosticsPanel } from '../components/invigilation/SfuDiagnosticsPanel';
import {
  formatTimestamp,
  getMicrophoneBadgeMeta,
  getPlatformBadgeMeta,
  getScreenBadgeMeta,
  type ActivityHistoryItem,
  type CallHistoryItem,
  type ChatMessage,
  type DashboardStats,
  type ExamOption,
  type InterventionType,
  type InvigilationEventItem,
  type RosterStudent,
  type StreamViewMode,
  type SubView
} from '../types/liveInvigilation';

const PRESET_MESSAGES = [
  'Please look directly at your screen.',
  'Please maintain your examination position.',
  'Your camera appears disconnected. Please check your webcam.',
  'Please contact the examination invigilator.'
];

const SUBVIEW_STORAGE_KEY = 'gtst_admin_invig_subview_v1';
const STUDENT_STORAGE_KEY = 'gtst_admin_invig_student_v1';
const VALID_SUBVIEWS = new Set<SubView>(['overview', 'grid', 'individual', 'communication', 'security', 'history']);

function shallowEqualStats(a: DashboardStats, b: DashboardStats): boolean {
  return (
    a.totalEligible === b.totalEligible &&
    a.videoConnected === b.videoConnected &&
    a.cameraDisconnected === b.cameraDisconnected &&
    a.currentlyWriting === b.currentlyWriting &&
    a.submitted === b.submitted &&
    a.pendingActivityAlerts === b.pendingActivityAlerts &&
    a.activeAudioCalls === b.activeAudioCalls &&
    a.screenSharingActive === b.screenSharingActive &&
    a.screenSharingUnavailable === b.screenSharingUnavailable &&
    a.screenShareInterrupted === b.screenShareInterrupted &&
    a.desktopStudents === b.desktopStudents &&
    a.mobileBrowserStudents === b.mobileBrowserStudents &&
    a.androidAppStudents === b.androidAppStudents
  );
}

const AdminSfuStatusPill = React.memo(function AdminSfuStatusPill({
  sfuConfigured
}: {
  sfuConfigured: boolean;
}) {
  const metrics = useInvigilationMediaMetrics();
  return (
    <span
      className={`px-2.5 py-1 rounded-full text-[11px] font-semibold ${
        metrics.adminSfuStatus === 'CONNECTED'
          ? 'bg-sky-50 text-sky-700 border border-sky-200'
          : metrics.adminSfuStatus === 'CONNECTING' || metrics.adminSfuStatus === 'RECONNECTING'
            ? 'bg-amber-50 text-amber-700 border border-amber-200'
            : 'bg-slate-100 text-slate-600'
      }`}
      data-admin-sfu-status={metrics.adminSfuStatus}
    >
      SFU WebRTC: {sfuConfigured ? metrics.adminSfuStatus : 'UNCONFIGURED'}
    </span>
  );
});

const LiveGridSection = React.memo(function LiveGridSection({
  gridStreamMode,
  onChangeGridStreamMode,
  onOpenStudent,
  onRequestAudioCall,
  onRetryMedia,
  page,
  totalPages,
  totalStudents,
  onPrevPage,
  onNextPage
}: {
  gridStreamMode: StreamViewMode;
  onChangeGridStreamMode: (mode: StreamViewMode) => void;
  onOpenStudent: (candidateId: string, view: SubView) => void;
  onRequestAudioCall: (candidateId: string) => void;
  onRetryMedia: (candidateId: string) => void;
  page: number;
  totalPages: number;
  totalStudents: number;
  onPrevPage: () => void;
  onNextPage: () => void;
}) {
  const visibleIds = useVisibleStudentIds();

  return (
    <div className="space-y-4">
      <div className="bg-white border border-slate-200 rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 shadow-sm">
        <div className="text-xs font-semibold text-slate-700 flex items-center gap-2">
          <Monitor className="w-4 h-4 text-slate-500" />
          <span>Multi-Student Stream Display Mode:</span>
        </div>
        <div className="flex items-center gap-1.5">
          {([
            ['both', 'Camera + Screen'],
            ['screen', 'Student Screens'],
            ['camera', 'Camera Only']
          ] as const).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              onClick={() => onChangeGridStreamMode(mode)}
              className={`px-3 py-1 rounded-lg text-xs font-semibold transition ${
                gridStreamMode === mode
                  ? 'bg-slate-900 text-white'
                  : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {visibleIds.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-10 text-center text-xs text-slate-400">
          No students match the current monitoring filters.
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {visibleIds.map((id) => (
            <StudentMonitoringCard
              key={id}
              candidateId={id}
              gridStreamMode={gridStreamMode}
              onOpenStudent={onOpenStudent}
              onRequestAudioCall={onRequestAudioCall}
              onRetryMedia={onRetryMedia}
            />
          ))}
        </div>
      )}

      <div className="flex items-center justify-between bg-white border border-slate-200 rounded-xl px-4 py-3 text-xs">
        <span className="text-slate-600">
          Page <strong>{page}</strong> of <strong>{totalPages}</strong> ({totalStudents} candidates)
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={page <= 1}
            onClick={onPrevPage}
            className="px-3 py-1.5 rounded-lg border border-slate-200 disabled:opacity-40 flex items-center gap-1"
          >
            <ChevronLeft className="w-3.5 h-3.5" /> Prev
          </button>
          <button
            type="button"
            disabled={page >= totalPages}
            onClick={onNextPage}
            className="px-3 py-1.5 rounded-lg border border-slate-200 disabled:opacity-40 flex items-center gap-1"
          >
            Next <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <SfuDiagnosticsPanel />
    </div>
  );
});

const IndividualStudentView = React.memo(function IndividualStudentView({
  selectedStudentId,
  individualStreamMode,
  setIndividualStreamMode,
  callBusy,
  resettingCandidateId,
  onRequestAudioCall,
  onOpenIntervention,
  onResetExamAttempt,
  studentDetail,
  studentEvents,
  messages,
  messageInput,
  setMessageInput,
  sendingMessage,
  onSendMessage
}: {
  selectedStudentId: string;
  individualStreamMode: StreamViewMode;
  setIndividualStreamMode: (mode: StreamViewMode) => void;
  callBusy: boolean;
  resettingCandidateId: string | null;
  onRequestAudioCall: (candidateId: string) => void;
  onOpenIntervention: (type: InterventionType, st: RosterStudent) => void;
  onResetExamAttempt: (st: RosterStudent) => void;
  studentDetail: Record<string, unknown> | null;
  studentEvents: InvigilationEventItem[];
  messages: ChatMessage[];
  messageInput: string;
  setMessageInput: (val: string) => void;
  sendingMessage: boolean;
  onSendMessage: (text?: string) => void;
}) {
  const student = useRosterStudent(selectedStudentId);
  const media = useStudentMedia(selectedStudentId);
  const liveQuality = useStudentLiveQuality(selectedStudentId);
  const identity =
    student?.livekitIdentity ||
    (student?.candidateId
      ? `student:${student.candidateId}`
      : selectedStudentId
        ? `student:${selectedStudentId}`
        : '');
  const quality = liveQuality !== 'UNKNOWN' ? liveQuality : student?.connectionQuality || 'UNKNOWN';

  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
      <div className="lg:col-span-2 space-y-4">
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden shadow-sm">
          <div className="p-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-bold text-slate-900">
                {student?.fullName || 'Select a Student'}
              </h3>
              <p className="text-xs text-slate-500">
                {student?.registrationId} • Class {student?.studentClass} • {student?.slotLabel}
              </p>
            </div>
            {student && (
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-lg">
                  {([
                    ['both', 'Camera + Screen'],
                    ['screen', 'Screen Only'],
                    ['camera', 'Camera Only']
                  ] as const).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setIndividualStreamMode(mode)}
                      className={`px-2.5 py-1 rounded text-[11px] font-semibold transition ${
                        individualStreamMode === mode
                          ? 'bg-slate-900 text-white shadow-sm'
                          : 'text-slate-700 hover:bg-slate-200'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  disabled={callBusy}
                  onClick={() => onRequestAudioCall(student.candidateId)}
                  className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold px-3.5 py-2 rounded-lg flex items-center gap-1.5"
                >
                  <PhoneCall className="w-3.5 h-3.5" />
                  REQUEST AUDIO
                </button>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onOpenIntervention('WARN', student)}
                    className="bg-amber-500 hover:bg-amber-600 text-white text-xs font-bold px-2.5 py-2 rounded-lg flex items-center gap-1"
                    title="Issue warning"
                  >
                    <AlertTriangle className="w-3.5 h-3.5" />
                    Warn
                  </button>
                  {student.examStatus === 'PAUSED' ? (
                    <button
                      type="button"
                      onClick={() => onOpenIntervention('RESUME', student)}
                      className="bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold px-2.5 py-2 rounded-lg flex items-center gap-1"
                      title="Resume Exam"
                    >
                      <Play className="w-3.5 h-3.5" />
                      Resume Exam
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onOpenIntervention('PAUSE', student)}
                      className="bg-slate-700 hover:bg-slate-800 text-white text-xs font-bold px-2.5 py-2 rounded-lg flex items-center gap-1"
                      title="Pause Exam"
                    >
                      <Pause className="w-3.5 h-3.5" />
                      Pause Exam
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onOpenIntervention('FORCE_SUBMIT', student)}
                    className="bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold px-2.5 py-2 rounded-lg flex items-center gap-1"
                    title="Force Submit"
                  >
                    <CheckSquare className="w-3.5 h-3.5" />
                    Force Submit
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenIntervention('TERMINATE', student)}
                    className="bg-red-600 hover:bg-red-700 text-white text-xs font-bold px-2.5 py-2 rounded-lg flex items-center gap-1"
                    title="Terminate"
                  >
                    <Ban className="w-3.5 h-3.5" />
                    Terminate
                  </button>
                  <button
                    type="button"
                    disabled={resettingCandidateId === student.candidateId}
                    onClick={() => onResetExamAttempt(student)}
                    className="bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold px-2.5 py-2 rounded-lg flex items-center gap-1 shadow-sm"
                    title="Delete exam attempt and reset so the student can start fresh"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    {resettingCandidateId === student.candidateId ? 'Resetting…' : 'Delete & Start Fresh'}
                  </button>
                </div>
              </div>
            )}
          </div>

          {(student?.cameraStatus === 'DISABLED' ||
            student?.cameraStatus === 'DENIED' ||
            student?.screenShareStatus === 'INTERRUPTED' ||
            student?.screenShareStatus === 'STOPPED' ||
            student?.microphoneStatus === 'DENIED' ||
            student?.microphoneStatus === 'DISABLED') && (
            <div className="bg-red-50 border-b border-red-200 px-4 py-2 text-xs text-red-800 font-semibold flex flex-wrap items-center gap-3">
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
              {(student.cameraStatus === 'DISABLED' || student.cameraStatus === 'DENIED') && (
                <span>Camera {student.cameraStatus.toLowerCase()}.</span>
              )}
              {(student.screenShareStatus === 'INTERRUPTED' || student.screenShareStatus === 'STOPPED') && (
                <span>
                  Screen sharing {student.screenShareStatus.toLowerCase()} ({student.screenShareInterruptions || 1}x). Awaiting student reconnect or resume.
                </span>
              )}
              {(student.microphoneStatus === 'DENIED' || student.microphoneStatus === 'DISABLED') && (
                <span>Microphone {student.microphoneStatus.toLowerCase()}.</span>
              )}
            </div>
          )}

          {individualStreamMode === 'both' ? (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-1 bg-slate-950 h-96">
              <div className="md:col-span-2 h-full relative">
                <span className="absolute top-2 left-2 z-10 px-2 py-0.5 rounded bg-slate-900/80 text-white text-[10px] font-bold">
                  Student Screen Feed
                </span>
                <StudentScreenSharePlayer
                  stream={media.screenStream}
                  identity={identity}
                  screenShareStatus={student?.screenShareStatus || 'INACTIVE'}
                  lifecycleState={media.screenState}
                />
              </div>
              <div className="h-full relative">
                <span className="absolute top-2 left-2 z-10 px-2 py-0.5 rounded bg-slate-900/80 text-white text-[10px] font-bold">
                  Camera Feed
                </span>
                <StudentCameraPlayer
                  stream={media.cameraStream}
                  identity={identity}
                  connectionStatus={student?.connectionStatus || 'DISCONNECTED'}
                  cameraStatus={student?.cameraStatus || 'UNKNOWN'}
                  lifecycleState={media.cameraState}
                />
              </div>
            </div>
          ) : individualStreamMode === 'screen' ? (
            <div className="h-96 relative">
              <StudentScreenSharePlayer
                stream={media.screenStream}
                identity={identity}
                screenShareStatus={student?.screenShareStatus || 'INACTIVE'}
                lifecycleState={media.screenState}
              />
            </div>
          ) : (
            <div className="h-96 relative">
              <StudentCameraPlayer
                stream={media.cameraStream}
                identity={identity}
                connectionStatus={student?.connectionStatus || 'DISCONNECTED'}
                cameraStatus={student?.cameraStatus || 'UNKNOWN'}
                lifecycleState={media.cameraState}
              />
            </div>
          )}

          {studentDetail && (
            <div className="p-4 bg-slate-50 border-t border-slate-200 space-y-3 text-xs">
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
                <div>
                  <span className="text-slate-400 block text-[11px]">Connection</span>
                  <span className="font-bold text-slate-800">{student?.connectionStatus}</span>
                </div>
                <div>
                  <span className="text-slate-400 block text-[11px]">Camera / Mic</span>
                  <span className="font-bold text-slate-800">
                    {student?.cameraStatus || 'UNKNOWN'} /{' '}
                    {student?.microphoneStatus || student?.micPermissionStatus || 'UNKNOWN'}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 block text-[11px]">Screen Share</span>
                  <span className="font-bold text-slate-800">
                    {student?.screenShareStatus || 'INACTIVE'}
                    {student?.screenShareInterruptions ? ` (${student.screenShareInterruptions}x)` : ''}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 block text-[11px]">Quality</span>
                  <span className="font-bold text-slate-800">{quality}</span>
                </div>
                <div>
                  <span className="text-slate-400 block text-[11px]">Platform / Browser</span>
                  <span className="font-bold text-slate-800">
                    {getPlatformBadgeMeta(student?.monitoringPlatform, student?.deviceInfo).label}
                    {' • '}
                    {student?.browserInfo?.name || 'Unknown'}
                    {student?.browserInfo?.os ? ` (${student.browserInfo.os})` : ''}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 block text-[11px]">Exam / Alerts</span>
                  <span className="font-bold text-red-600">
                    {student?.examStatus} ({student?.pendingAlerts || 0})
                  </span>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-200/80 text-[11px]">
                <span className="font-semibold text-slate-500">Capabilities:</span>
                {[
                  {
                    label: 'Camera API (getUserMedia)',
                    supported: Boolean(student?.browserCapabilities?.getUserMedia)
                  },
                  {
                    label: 'Screen API (getDisplayMedia)',
                    supported: Boolean(student?.browserCapabilities?.getDisplayMedia)
                  },
                  {
                    label: 'Tab Visibility',
                    supported: student?.browserCapabilities?.visibilityState !== false
                  },
                  {
                    label: 'Fullscreen API',
                    supported: Boolean(student?.browserCapabilities?.fullscreenEnabled)
                  }
                ].map((cap) => (
                  <span
                    key={cap.label}
                    className={`px-2 py-0.5 rounded-full font-semibold ${
                      cap.supported ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'
                    }`}
                  >
                    {cap.label}: {cap.supported ? 'Yes' : 'No'}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-sm">
          <h4 className="text-xs font-bold uppercase text-slate-500 mb-3">Student Invigilation &amp; Connection Events</h4>
          <div className="max-h-56 overflow-y-auto divide-y divide-slate-100 text-xs">
            {studentEvents.length === 0 ? (
              <div className="py-4 text-slate-400 text-center">No invigilation events recorded yet.</div>
            ) : (
              studentEvents.map((ev) => (
                <div key={ev.id} className="py-2 flex items-center justify-between">
                  <div>
                    <span className="font-semibold text-slate-800">{ev.event_type}</span>
                    <span className="ml-2 text-slate-400">({ev.actor_role})</span>
                  </div>
                  <span className="text-slate-400">{formatTimestamp(ev.created_at)}</span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl shadow-sm flex flex-col h-[560px]">
        <div className="p-3.5 border-b border-slate-200 font-bold text-xs text-slate-800 flex items-center justify-between">
          <span>Direct Student Communication</span>
          <span className="text-[11px] font-normal text-slate-400">Admin-Initiated</span>
        </div>

        <div className="p-2.5 border-b border-slate-100 bg-slate-50 flex flex-wrap gap-1.5">
          {PRESET_MESSAGES.map((preset) => (
            <button
              key={preset}
              type="button"
              onClick={() => onSendMessage(preset)}
              className="text-[11px] bg-white border border-slate-200 hover:border-blue-400 text-slate-700 px-2 py-1 rounded"
            >
              {preset}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto p-3 space-y-2 bg-slate-50/50">
          {messages.length === 0 ? (
            <div className="text-xs text-slate-400 text-center py-12">
              Send a message above or below to initiate a conversation with this student.
            </div>
          ) : (
            messages.map((m) => (
              <div
                key={m.id}
                className={`max-w-[85%] rounded-lg p-2.5 text-xs ${
                  m.sender_role === 'ADMIN' ? 'ml-auto bg-slate-900 text-white' : 'mr-auto bg-white border border-slate-200 text-slate-800'
                }`}
              >
                <div className="text-[10px] opacity-75 mb-0.5 flex items-center justify-between gap-2">
                  <span>{m.sender_role === 'ADMIN' ? 'Admin' : 'Student'}</span>
                  <span>{formatTimestamp(m.created_at)} • {m.delivery_status}</span>
                </div>
                <div>{m.message_text}</div>
              </div>
            ))
          )}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            onSendMessage();
          }}
          className="p-3 border-t border-slate-200 flex gap-2"
        >
          <input
            type="text"
            value={messageInput}
            onChange={(e) => setMessageInput(e.target.value)}
            placeholder="Type an instruction to student..."
            className="flex-1 text-xs border border-slate-300 rounded-lg px-3 py-2"
          />
          <button
            type="submit"
            disabled={sendingMessage || !messageInput.trim()}
            className="bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-xs font-bold px-3.5 py-2 rounded-lg flex items-center gap-1"
          >
            <Send className="w-3.5 h-3.5" />
            Send
          </button>
        </form>
      </div>
    </div>
  );
});

function LiveInvigilationPageInner({ onSync }: { onSync?: (status: 'connected' | 'offline' | 'reconnecting') => void }) {
  const store = useInvigilationStore();

  const [subView, setSubViewState] = useState<SubView>(() => {
    try {
      const saved = sessionStorage.getItem(SUBVIEW_STORAGE_KEY) as SubView | null;
      return saved && VALID_SUBVIEWS.has(saved) ? saved : 'overview';
    } catch {
      return 'overview';
    }
  });
  const setSubView = useCallback((next: SubView) => {
    setSubViewState(next);
    try {
      sessionStorage.setItem(SUBVIEW_STORAGE_KEY, next);
    } catch {
      // Ignore
    }
  }, []);

  const [featureEnabled, setFeatureEnabled] = useState<boolean | null>(null);
  const [sfuConfigured, setSfuConfigured] = useState(false);

  const [exams, setExams] = useState<ExamOption[]>([]);
  const [selectedExamId, setSelectedExamId] = useState<string>('');
  const [classFilter, setClassFilter] = useState<string>('all');
  const [slotFilter, setSlotFilter] = useState<string>('all');
  const [connectionFilter, setConnectionFilter] = useState<string>('all');
  const [screenShareFilter, setScreenShareFilter] = useState<string>('all');
  const [platformFilter, setPlatformFilter] = useState<string>('all');
  const [riskFilter, setRiskFilter] = useState<string>('all');
  const [gridStreamMode, setGridStreamMode] = useState<StreamViewMode>('both');
  const [individualStreamMode, setIndividualStreamMode] = useState<StreamViewMode>('both');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [securityRefreshTick, setSecurityRefreshTick] = useState(0);
  const [interventionModal, setInterventionModal] = useState<{ type: InterventionType; student: RosterStudent } | null>(null);
  const [interventionInput, setInterventionInput] = useState('');
  const [interventionBusy, setInterventionBusy] = useState(false);
  const [interventionError, setInterventionError] = useState('');

  const [stats, setStats] = useState<DashboardStats>({
    totalEligible: 0,
    videoConnected: 0,
    cameraDisconnected: 0,
    currentlyWriting: 0,
    submitted: 0,
    pendingActivityAlerts: 0,
    activeAudioCalls: 0,
    screenSharingActive: 0,
    screenSharingUnavailable: 0,
    screenShareInterrupted: 0
  });

  const [students, setStudents] = useState<RosterStudent[]>([]);
  const [totalStudents, setTotalStudents] = useState(0);
  const [page, setPage] = useState(1);
  const [limit] = useState(12);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string>('');

  const [selectedStudentId, setSelectedStudentIdState] = useState<string>(() => {
    try {
      return sessionStorage.getItem(STUDENT_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  });
  const setSelectedStudentId = useCallback((sid: string) => {
    setSelectedStudentIdState(sid);
    try {
      if (sid) sessionStorage.setItem(STUDENT_STORAGE_KEY, sid);
      else sessionStorage.removeItem(STUDENT_STORAGE_KEY);
    } catch {
      // Ignore
    }
  }, []);

  const [studentDetail, setStudentDetail] = useState<Record<string, unknown> | null>(null);
  const [studentEvents, setStudentEvents] = useState<InvigilationEventItem[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [messageInput, setMessageInput] = useState('');
  const [sendingMessage, setSendingMessage] = useState(false);

  const [activeAdminCall, setActiveAdminCall] = useState<{
    callId: string;
    studentId: string;
    studentName: string;
    status: string;
    roomName: string;
  } | null>(null);
  const [callBusy, setCallBusy] = useState(false);

  const [callsHistory, setCallsHistory] = useState<CallHistoryItem[]>([]);
  const [activityHistory, setActivityHistory] = useState<ActivityHistoryItem[]>([]);

  const adminIceServersRef = useRef<RTCIceServer[]>([]);
  const auditedScreenViewRef = useRef<string>('');
  const adminAudioPcRef = useRef<RTCPeerConnection | null>(null);
  const adminAudioSessionIdRef = useRef<string>('');
  const adminAudioCallIdRef = useRef<string>('');
  const adminAudioSubscribedRef = useRef<boolean>(false);
  const adminAudioQueueRef = useRef(createSerialQueue());
  const adminMicTrackRef = useRef<MediaStreamTrack | null>(null);
  const audioContainerRef = useRef<HTMLDivElement | null>(null);
  const lastFilterKeyRef = useRef<string>('');

  const selectedExam = exams.find((e) => e.id === selectedExamId) || null;
  const selectedStudentFromRoster = useRosterStudent(selectedStudentId) || students.find((s) => s.candidateId === selectedStudentId) || null;

  // 1. Check config & load exams
  useEffect(() => {
    let cancelled = false;
    fetchInvigilationConfig()
      .then((cfg) => {
        if (cancelled) return;
        const isEnabled = Boolean(cfg?.enabled);
        setFeatureEnabled(isEnabled);
        setSfuConfigured(Boolean(cfg?.configured));
        if (Array.isArray(cfg?.iceServers)) {
          adminIceServersRef.current = cfg.iceServers as RTCIceServer[];
          store.setIceServers(cfg.iceServers as RTCIceServer[]);
        }
        if (isEnabled) {
          fetchInvigilationExams()
            .then((res) => {
              if (cancelled) return;
              const list: ExamOption[] = Array.isArray(res?.exams) ? res.exams : [];
              setExams(list);
              if (res?.activeExamId) {
                setSelectedExamId(res.activeExamId);
              } else if (list[0]?.id) {
                setSelectedExamId(list[0].id);
              }
            })
            .catch((err) => {
              if (!cancelled) setErrorMsg(err?.message || 'Unable to load exams');
            });
        }
      })
      .catch(() => {
        if (!cancelled) setFeatureEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, [store]);

  // 2. Refresh stats & authoritative roster snapshot (feeds separated InvigilationStore)
  const refreshData = useCallback(async (showSpinner = false) => {
    if (!featureEnabled || !selectedExamId) return;
    if (showSpinner) setLoading(true);
    setErrorMsg('');
    try {
      const [statsRes, rosterRes] = await Promise.all([
        fetchInvigilationDashboardStats({
          examId: selectedExamId,
          class: classFilter,
          slot: slotFilter
        }),
        fetchInvigilationStudents({
          examId: selectedExamId,
          class: classFilter,
          slot: slotFilter,
          connectionStatus: connectionFilter,
          screenShareStatus: screenShareFilter,
          monitoringPlatform: platformFilter,
          riskFilter,
          search: searchQuery,
          page,
          limit
        })
      ]);

      if (statsRes?.stats) {
        setStats((prev) => (shallowEqualStats(prev, statsRes.stats) ? prev : statsRes.stats));
      }

      if (Array.isArray(rosterRes?.students)) {
        const filterKey = `${selectedExamId}|${classFilter}|${slotFilter}|${connectionFilter}|${screenShareFilter}|${platformFilter}|${riskFilter}|${searchQuery}|${page}|${limit}`;
        const resetOrder = lastFilterKeyRef.current !== filterKey;
        lastFilterKeyRef.current = filterKey;

        const syncSeq = typeof rosterRes.syncSeq === 'number' ? rosterRes.syncSeq : Date.now() * 1000;
        store.applyRosterSnapshot(rosterRes.students, syncSeq, {
          allowRemoveMissing: true,
          resetOrder
        });

        setStudents(rosterRes.students);
        setTotalStudents(rosterRes.total || 0);
        if (!selectedStudentId && rosterRes.students[0]?.candidateId) {
          setSelectedStudentId(rosterRes.students[0].candidateId);
        }
        setActiveAdminCall((prev) => {
          if (!prev) return null;
          const match = rosterRes.students.find((s: RosterStudent) => s.candidateId === prev.studentId);
          if (!match?.activeCall) return null;
          return prev.status === match.activeCall.call_status ? prev : { ...prev, status: match.activeCall.call_status };
        });
      }
      onSync?.('connected');
    } catch (err: unknown) {
      onSync?.('offline');
      const msg = err instanceof Error ? err.message : 'Unable to refresh live invigilation data';
      setErrorMsg(msg);
    } finally {
      if (showSpinner) setLoading(false);
    }
  }, [
    featureEnabled,
    selectedExamId,
    classFilter,
    slotFilter,
    connectionFilter,
    screenShareFilter,
    platformFilter,
    riskFilter,
    searchQuery,
    page,
    limit,
    selectedStudentId,
    setSelectedStudentId,
    store,
    onSync
  ]);

  // Synchronize viewport params to separated SFU Media Store whenever view/mode changes
  useEffect(() => {
    store.syncViewportSubscriptions({
      enabled: Boolean(featureEnabled),
      sfuConfigured,
      examId: selectedExamId,
      subView,
      selectedStudentId,
      gridStreamMode,
      individualStreamMode
    });
  }, [
    store,
    featureEnabled,
    sfuConfigured,
    selectedExamId,
    subView,
    selectedStudentId,
    gridStreamMode,
    individualStreamMode
  ]);

  const trySubscribeStudentAudioCallTrack = useCallback(async (callId: string) => {
    const pc = adminAudioPcRef.current;
    const sessionId = adminAudioSessionIdRef.current;
    if (!callId || !pc || !sessionId || pc.signalingState === 'closed' || adminAudioSubscribedRef.current) {
      return;
    }

    await adminAudioQueueRef.current(async () => {
      if (
        adminAudioSubscribedRef.current ||
        adminAudioCallIdRef.current !== callId ||
        !adminAudioPcRef.current ||
        adminAudioPcRef.current.signalingState === 'closed'
      ) {
        return;
      }

      const subRes = await subscribeAdminAudioCallTrack({
        callId,
        adminSessionId: sessionId
      });

      if (subRes?.waitingForStudent || !subRes?.sessionDescription?.sdp) {
        return;
      }

      await completeAdminSfuAnswer({
        pc: adminAudioPcRef.current,
        sessionDescription: subRes.sessionDescription,
        requiresImmediateRenegotiation: Boolean(subRes.requiresImmediateRenegotiation),
        renegotiateFn: (desc) =>
          renegotiateAdminSfuSession({
            adminSessionId: sessionId,
            callId,
            sessionDescription: desc
          })
      });

      adminAudioSubscribedRef.current = true;
      setActiveAdminCall((prev) => (prev && prev.callId === callId ? { ...prev, status: 'ACTIVE' } : prev));
    }).catch(() => {
      // Allow subsequent socket event or polling fallback to retry
    });
  }, []);

  const handleSocketSignal = useCallback(
    (kind: string, payload: unknown) => {
      const data = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      if (kind === 'audio_call_accepted') {
        const cid = String(data.callId || adminAudioCallIdRef.current || '');
        if (cid) {
          setActiveAdminCall((prev) => (prev && prev.callId === cid ? { ...prev, status: 'ACTIVE' } : prev));
          void trySubscribeStudentAudioCallTrack(cid);
        }
        return;
      }
      if (kind === 'audio_call_ended') {
        const cid = String(data.callId || '');
        if (!cid || cid === adminAudioCallIdRef.current) {
          adminAudioSubscribedRef.current = false;
          setActiveAdminCall(null);
        }
        return;
      }
      if (data.isAudioCall && data.callId) {
        void trySubscribeStudentAudioCallTrack(String(data.callId));
        return;
      }
      if (kind === 'alert' || kind === 'action' || kind === 'multiple_session') {
        setSecurityRefreshTick((t) => t + 1);
      }
      store.applySocketEvent(kind, payload, {
        onRefreshNeeded: () => {
          void refreshData(false);
        }
      });
    },
    [store, trySubscribeStudentAudioCallTrack, refreshData]
  );

  const handleSocketReconnect = useCallback(() => {
    void refreshData(false);
    if (selectedExamId) {
      void store.reconcileAfterSocketReconnect(selectedExamId);
    }
  }, [refreshData, store, selectedExamId]);

  const { socketConnected, liveFeed } = useAdminProctoringSocket({
    enabled: Boolean(featureEnabled && selectedExamId),
    examId: selectedExamId,
    onSignal: handleSocketSignal,
    onReconnect: handleSocketReconnect
  });

  useEffect(() => {
    if (!featureEnabled || !selectedExamId) return undefined;
    refreshData(true);
    const interval = setInterval(() => refreshData(false), 5000);
    return () => clearInterval(interval);
  }, [featureEnabled, selectedExamId, refreshData]);

  // Clean up audio peer on page unmount
  useEffect(() => {
    return () => {
      if (adminMicTrackRef.current) {
        try {
          adminMicTrackRef.current.stop();
        } catch {
          // Ignore
        }
        adminMicTrackRef.current = null;
      }
      if (adminAudioPcRef.current) {
        try {
          adminAudioPcRef.current.ontrack = null;
          adminAudioPcRef.current.close();
        } catch {
          // Ignore
        }
        adminAudioPcRef.current = null;
      }
    };
  }, []);

  // Load individual detail & chat when selected
  const refreshSelectedStudent = useCallback(async () => {
    if (!featureEnabled || !selectedStudentId || !selectedExamId) return;
    try {
      const [detailRes, eventsRes, msgRes] = await Promise.all([
        fetchInvigilationStudentDetail(selectedStudentId, { examId: selectedExamId }),
        fetchInvigilationStudentEvents(selectedStudentId, { examId: selectedExamId }),
        fetchInvigilationMessages(selectedStudentId, { examId: selectedExamId })
      ]);
      setStudentDetail(detailRes || null);
      setStudentEvents(Array.isArray(eventsRes?.events) ? eventsRes.events : []);
      setMessages(Array.isArray(msgRes?.messages) ? msgRes.messages : []);
    } catch {
      // Non-blocking
    }
  }, [featureEnabled, selectedStudentId, selectedExamId]);

  useEffect(() => {
    if (!featureEnabled || !selectedStudentId || (subView !== 'individual' && subView !== 'communication')) {
      return undefined;
    }
    refreshSelectedStudent();
    const timer = setInterval(refreshSelectedStudent, 4000);
    return () => clearInterval(timer);
  }, [featureEnabled, selectedStudentId, subView, refreshSelectedStudent]);

  const refreshHistory = useCallback(async () => {
    if (!featureEnabled || !selectedExamId) return;
    try {
      const [callsRes, actRes] = await Promise.all([
        fetchInvigilationCalls({ examId: selectedExamId }),
        fetchInvigilationActivity({ examId: selectedExamId })
      ]);
      setCallsHistory(Array.isArray(callsRes?.calls) ? callsRes.calls : []);
      setActivityHistory(Array.isArray(actRes?.activities) ? actRes.activities : []);
    } catch {
      // Non-blocking
    }
  }, [featureEnabled, selectedExamId]);

  useEffect(() => {
    if (subView === 'history') {
      refreshHistory();
    }
  }, [subView, refreshHistory]);

  useEffect(() => {
    if (!featureEnabled || subView !== 'individual' || !selectedStudentId || individualStreamMode === 'camera') {
      return;
    }
    const liveSessionId = selectedStudentFromRoster?.liveSessionId;
    if (!liveSessionId) return;
    const viewMode = individualStreamMode === 'screen' ? 'SCREEN_ONLY' : 'CAMERA_AND_SCREEN';
    const auditKey = `${selectedStudentId}:${viewMode}`;
    if (auditedScreenViewRef.current === auditKey) return;
    auditedScreenViewRef.current = auditKey;
    auditAdminScreenView({
      liveSessionId,
      candidateId: selectedStudentId,
      examId: selectedExamId,
      viewMode,
      action: 'OPENED'
    }).catch(() => {});
  }, [featureEnabled, subView, selectedStudentId, selectedStudentFromRoster?.liveSessionId, selectedExamId, individualStreamMode]);

  const handleOpenStudentById = useCallback(
    (studentId: string, targetView: SubView = 'individual') => {
      setSelectedStudentId(studentId);
      setSubView(targetView);
    },
    [setSelectedStudentId, setSubView]
  );

  const handleRetryStudentMedia = useCallback(
    (candidateId: string) => {
      store.retryStudentMedia(candidateId);
    },
    [store]
  );

  const handleOpenIntervention = useCallback((type: InterventionType, st: RosterStudent) => {
    setInterventionModal({ type, student: st });
    setInterventionInput('');
    setInterventionError('');
  }, []);

  const handleSubmitIntervention = useCallback(
    async (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (!interventionModal || interventionBusy) return;
      const { type, student } = interventionModal;
      const sessionId = student.examSessionId;
      if (!sessionId) {
        setInterventionError('This candidate does not have an active exam session ID yet.');
        return;
      }

      const trimmed = interventionInput.trim();
      if (type === 'WARN' && trimmed.length < 2) {
        setInterventionError('A warning message (min 2 characters) is required.');
        return;
      }
      if ((type === 'PAUSE' || type === 'FORCE_SUBMIT' || type === 'TERMINATE') && trimmed.length < 3) {
        setInterventionError('An audit reason (min 3 characters) is required.');
        return;
      }

      setInterventionBusy(true);
      setInterventionError('');
      try {
        if (type === 'WARN') {
          await warnStudentSession(sessionId, { message: trimmed, reason: trimmed });
        } else if (type === 'PAUSE') {
          await pauseStudentSession(sessionId, { reason: trimmed });
        } else if (type === 'RESUME') {
          await resumeStudentSession(sessionId, trimmed ? { reason: trimmed } : {});
        } else if (type === 'FORCE_SUBMIT') {
          await forceSubmitStudentSession(sessionId, { reason: trimmed });
        } else if (type === 'TERMINATE') {
          await terminateStudentSession(sessionId, { reason: trimmed });
        }

        setInterventionModal(null);
        setInterventionInput('');
        setSecurityRefreshTick((t) => t + 1);
        await refreshData(false);
        if (selectedStudentId === student.candidateId) {
          await refreshSelectedStudent();
        }
      } catch (err: unknown) {
        setInterventionError(err instanceof Error ? err.message : 'Unable to apply administrative intervention.');
      } finally {
        setInterventionBusy(false);
      }
    },
    [interventionModal, interventionBusy, interventionInput, refreshData, selectedStudentId, refreshSelectedStudent]
  );

  const [resettingCandidateId, setResettingCandidateId] = useState<string | null>(null);

  const handleResetExamAttempt = useCallback(
    async (st: RosterStudent) => {
      const name = st.fullName || 'this student';
      const regId = st.registrationId || '';
      if (!window.confirm(`Reset exam attempt for ${name} (${regId})?\n\nThis will completely delete submitted answers, score, and session records so the student can start the examination fresh.\n\nStudent registration remains safe.`)) {
        return;
      }
      setResettingCandidateId(st.candidateId);
      try {
        await resetCandidateExamAttempt(st.candidateId, 'Admin reset from Live Invigilation page');
        alert(`Exam attempt for ${name} has been reset. The student can now take the exam completely fresh!`);
        setSecurityRefreshTick((t) => t + 1);
        await refreshData(false);
      } catch (err: unknown) {
        alert(err instanceof Error ? err.message : 'Unable to reset exam attempt.');
      } finally {
        setResettingCandidateId(null);
      }
    },
    [refreshData]
  );

  const handleSendMessage = useCallback(
    async (textToSend?: string) => {
      const text = (textToSend ?? messageInput).trim();
      if (!text || !selectedStudentId || sendingMessage) return;
      setSendingMessage(true);
      try {
        const res = await sendInvigilationMessage({
          studentId: selectedStudentId,
          examId: selectedExamId,
          messageText: text
        });
        if (res?.message) {
          setMessages((prev) => [...prev, res.message]);
        }
        if (!textToSend) setMessageInput('');
      } catch (err: unknown) {
        setErrorMsg(err instanceof Error ? err.message : 'Unable to send message');
      } finally {
        setSendingMessage(false);
      }
    },
    [messageInput, selectedStudentId, selectedExamId, sendingMessage]
  );

  const cleanupAdminAudioRoom = useCallback(() => {
    adminAudioSubscribedRef.current = false;
    adminAudioSessionIdRef.current = '';
    adminAudioCallIdRef.current = '';
    if (adminMicTrackRef.current) {
      try {
        adminMicTrackRef.current.stop();
      } catch {
        // Ignore
      }
      adminMicTrackRef.current = null;
    }
    if (adminAudioPcRef.current) {
      try {
        adminAudioPcRef.current.ontrack = null;
        adminAudioPcRef.current.close();
      } catch {
        // Ignore
      }
      adminAudioPcRef.current = null;
    }
    if (audioContainerRef.current) {
      audioContainerRef.current.innerHTML = '';
    }
  }, []);

  useEffect(() => {
    if (!activeAdminCall?.callId || activeAdminCall.status !== 'ACTIVE' || adminAudioSubscribedRef.current) {
      return undefined;
    }
    const callId = activeAdminCall.callId;
    void trySubscribeStudentAudioCallTrack(callId);
    const retryTimer = setInterval(() => {
      if (adminAudioSubscribedRef.current) {
        clearInterval(retryTimer);
        return;
      }
      void trySubscribeStudentAudioCallTrack(callId);
    }, 1200);
    return () => clearInterval(retryTimer);
  }, [activeAdminCall?.callId, activeAdminCall?.status, trySubscribeStudentAudioCallTrack]);

  const handleRequestAudioCallById = useCallback(
    async (candidateId: string) => {
      const student = store.getStudent(candidateId);
      if (!student || callBusy) return;
      setCallBusy(true);
      setErrorMsg('');

      let micStream: MediaStream | null = null;
      try {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          video: false
        });
      } catch {
        setErrorMsg('Admin microphone permission is required to initiate a two-way audio call.');
        setCallBusy(false);
        return;
      }

      try {
        const res = await requestInvigilationAudioCall({
          studentId: student.candidateId,
          examId: selectedExamId,
          reason: 'Live invigilation audio check'
        });

        setActiveAdminCall({
          callId: res.call.id,
          studentId: student.candidateId,
          studentName: student.fullName,
          status: res.call.call_status,
          roomName: res.audio.roomName
        });

        cleanupAdminAudioRoom();
        const iceServers = Array.isArray(res?.audio?.iceServers) && res.audio.iceServers.length
          ? (res.audio.iceServers as RTCIceServer[])
          : adminIceServersRef.current;
        const callPc = createAdminPeerConnection(iceServers);
        adminAudioPcRef.current = callPc;
        adminAudioSessionIdRef.current = String(res.audio.sessionId || '');
        adminAudioCallIdRef.current = String(res.call.id || '');
        adminAudioSubscribedRef.current = false;

        callPc.ontrack = (event: RTCTrackEvent) => {
          if (event.track.kind === 'audio' && audioContainerRef.current) {
            audioContainerRef.current.innerHTML = '';
            const el = document.createElement('audio');
            el.autoplay = true;
            el.srcObject = (event.streams && event.streams[0]) || new MediaStream([event.track]);
            el.setAttribute('data-remote-audio', 'student');
            audioContainerRef.current.appendChild(el);
            el.play?.().catch(() => {});
            setActiveAdminCall((prev) => (prev ? { ...prev, status: 'ACTIVE' } : prev));
          }
        };

        setCallBusy(false);

        try {
          const rawMic = micStream.getAudioTracks()[0];
          if (rawMic && res.audio?.sessionId) {
            adminMicTrackRef.current = rawMic;
            await adminAudioQueueRef.current(async () => {
              await publishAdminAudioToSfu({
                pc: callPc,
                track: rawMic,
                publishFn: ({ mid, sessionDescription }) =>
                  publishAdminAudioCallTrack({
                    callId: res.call.id,
                    adminSessionId: res.audio.sessionId,
                    mid,
                    sessionDescription
                  }),
                renegotiateFn: (desc) =>
                  renegotiateAdminSfuSession({
                    adminSessionId: res.audio.sessionId,
                    callId: res.call.id,
                    sessionDescription: desc
                  })
              });
            });
          }
          if (res.call.call_status === 'ACTIVE') {
            void trySubscribeStudentAudioCallTrack(res.call.id);
          }
        } catch {
          // Keep call signaling active if SFU media host is offline in local staging
        }
      } catch (err: unknown) {
        micStream.getTracks().forEach((t) => t.stop());
        setErrorMsg(err instanceof Error ? err.message : 'Unable to request audio call');
        setCallBusy(false);
      }
    },
    [store, callBusy, selectedExamId, cleanupAdminAudioRoom, trySubscribeStudentAudioCallTrack]
  );

  const handleEndAdminCall = async () => {
    if (!activeAdminCall || callBusy) return;
    setCallBusy(true);
    try {
      await endInvigilationAudioCall(activeAdminCall.callId);
    } catch {
      // Always clean up local audio
    } finally {
      cleanupAdminAudioRoom();
      setActiveAdminCall(null);
      setCallBusy(false);
      refreshData(false);
      // Keep call signaling active if WebRTC negotiation fails in constrained environments
    }
  };

  const handlePrevPage = useCallback(() => setPage((p) => Math.max(1, p - 1)), []);
  const handleNextPage = useCallback(() => {
    setPage((p) => Math.min(Math.max(1, Math.ceil(totalStudents / limit)), p + 1));
  }, [totalStudents, limit]);

  if (featureEnabled === false) {
    return (
      <div className="p-6 max-w-4xl mx-auto">
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-6 text-amber-900 shadow-sm">
          <div className="flex items-center gap-3 mb-2">
            <ShieldAlert className="w-6 h-6 text-amber-600" />
            <h2 className="text-lg font-bold">Live Invigilation Module Is Disabled (Feature Flag Off)</h2>
          </div>
          <p className="text-sm text-amber-800 leading-relaxed mb-3">
            The Live Invigilation &amp; Student Communication system is installed and ready, but is currently gated behind
            <code className="mx-1 px-1.5 py-0.5 bg-amber-100 rounded font-mono text-xs">LIVE_INVIGILATION_ENABLED=false</code>
            so existing examination operations remain unaffected until rollout.
          </p>
          <p className="text-xs text-amber-700">
            To activate live video streaming via Cloudflare Realtime SFU, two-way text chat, and two-way audio calls, set
            <code className="mx-1 px-1.5 py-0.5 bg-amber-100 rounded font-mono">LIVE_INVIGILATION_ENABLED=true</code>
            along with <code className="px-1.5 py-0.5 bg-amber-100 rounded font-mono">CLOUDFLARE_REALTIME_APP_ID</code> and{' '}
            <code className="px-1.5 py-0.5 bg-amber-100 rounded font-mono">CLOUDFLARE_REALTIME_API_TOKEN</code> in the backend environment.
          </p>
        </div>
      </div>
    );
  }

  const totalPages = Math.max(1, Math.ceil(totalStudents / limit));

  return (
    <div className="space-y-5">
      <div ref={audioContainerRef} className="hidden" aria-hidden="true" />

      {activeAdminCall && (
        <div className="bg-emerald-900 text-white px-5 py-3 rounded-xl shadow-md flex items-center justify-between">
          <div className="flex items-center gap-3">
            <span className="w-3 h-3 rounded-full bg-emerald-400 animate-pulse" />
            <div>
              <div className="text-sm font-bold flex items-center gap-2">
                <Mic className="w-4 h-4" />
                {activeAdminCall.status === 'ACTIVE'
                  ? `Two-Way Audio Call Active with ${activeAdminCall.studentName}`
                  : `Calling ${activeAdminCall.studentName} — Waiting for Student Acceptance & Mic Permission...`}
              </div>
              <div className="text-xs text-emerald-200">
                Private Room: {activeAdminCall.roomName}
              </div>
            </div>
          </div>
          <button
            type="button"
            disabled={callBusy}
            onClick={handleEndAdminCall}
            className="bg-red-600 hover:bg-red-700 text-white text-xs font-bold px-4 py-2 rounded-lg flex items-center gap-1.5"
          >
            <PhoneOff className="w-4 h-4" />
            End Audio Call
          </button>
        </div>
      )}

      <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-sm space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {([
              ['overview', '1. Overview', Activity],
              ['grid', '2. Live Video Grid', Video],
              ['individual', '3. Individual Student', Eye],
              ['communication', '4. Student Communication', MessageSquare],
              ['security', '5. Alerts, Evidence & Policy', ShieldAlert],
              ['history', '6. Activity History', History]
            ] as const).map(([key, label, Icon]) => (
              <button
                key={key}
                type="button"
                onClick={() => setSubView(key)}
                className={`px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition ${
                  subView === key ? 'bg-slate-900 text-white shadow-sm' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <AdminSfuStatusPill sfuConfigured={sfuConfigured} />
            <span
              className={`px-2.5 py-1 rounded-full text-[11px] font-semibold ${
                socketConnected ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-slate-100 text-slate-600'
              }`}
            >
              {socketConnected ? '● Real-Time Socket Live' : 'Polling Fallback'}
            </span>
            <button
              type="button"
              onClick={() => refreshData(true)}
              className="px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-50 flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-8 gap-3 pt-2 border-t border-slate-100">
          <div>
            <label className="block text-[11px] font-semibold text-slate-500 uppercase mb-1">Examination</label>
            <select
              value={selectedExamId}
              onChange={(e) => {
                setSelectedExamId(e.target.value);
                setPage(1);
              }}
              className="w-full text-xs border border-slate-300 rounded-lg px-2.5 py-2 bg-white"
            >
              {exams.map((ex) => (
                <option key={ex.id} value={ex.id}>
                  {ex.examName} ({ex.status})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-500 uppercase mb-1">Class Filter</label>
            <select
              value={classFilter}
              onChange={(e) => {
                setClassFilter(e.target.value);
                setPage(1);
              }}
              className="w-full text-xs border border-slate-300 rounded-lg px-2.5 py-2 bg-white"
            >
              <option value="all">All Classes</option>
              {(selectedExam?.classes || ['6', '7', '8', '9', '10']).map((cls) => {
                const rawVal = typeof cls === 'string' ? cls : cls.classKey || cls.className || String(cls);
                const rawLabel = typeof cls === 'string' ? cls : cls.className || cls.classKey || String(cls);
                return (
                  <option key={rawVal} value={rawVal}>
                    {String(rawLabel).startsWith('Class') ? rawLabel : `Class ${rawLabel}`}
                  </option>
                );
              })}
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-500 uppercase mb-1">Exam Slot Filter</label>
            <select
              value={slotFilter}
              onChange={(e) => {
                setSlotFilter(e.target.value);
                setPage(1);
              }}
              className="w-full text-xs border border-slate-300 rounded-lg px-2.5 py-2 bg-white"
            >
              <option value="all">All Slots</option>
              {selectedExam?.slot && <option value={selectedExam.slot.slotKey}>{selectedExam.slot.slotLabel}</option>}
              <option value="DEFAULT">Default Slot</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-500 uppercase mb-1">Connection Status</label>
            <select
              value={connectionFilter}
              onChange={(e) => {
                setConnectionFilter(e.target.value);
                setPage(1);
              }}
              className="w-full text-xs border border-slate-300 rounded-lg px-2.5 py-2 bg-white"
            >
              <option value="all">All Statuses</option>
              <option value="CONNECTED">Video Connected</option>
              <option value="RECONNECTING">Reconnecting</option>
              <option value="DISCONNECTED">Disconnected</option>
              <option value="CAMERA_DISCONNECTED">Camera Disconnected</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-500 uppercase mb-1">Screen Share</label>
            <select
              value={screenShareFilter}
              onChange={(e) => {
                setScreenShareFilter(e.target.value);
                setPage(1);
              }}
              className="w-full text-xs border border-slate-300 rounded-lg px-2.5 py-2 bg-white"
            >
              <option value="all">All Screens</option>
              <option value="ACTIVE">Screen Active</option>
              <option value="INTERRUPTED_OR_STOPPED">Interrupted / Stopped</option>
              <option value="DENIED">Permission Denied</option>
              <option value="UNAVAILABLE">Unavailable (Mobile)</option>
              <option value="INACTIVE">Not Started</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-500 uppercase mb-1">Platform</label>
            <select
              value={platformFilter}
              onChange={(e) => {
                setPlatformFilter(e.target.value);
                setPage(1);
              }}
              className="w-full text-xs border border-slate-300 rounded-lg px-2.5 py-2 bg-white"
            >
              <option value="all">All Platforms</option>
              <option value="DESKTOP_WEB">Desktop (Camera + Screen)</option>
              <option value="MOBILE_BROWSER">Mobile Browser (Camera Only)</option>
              <option value="ANDROID_APP">Android App (Native Capture)</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-500 uppercase mb-1">Risk &amp; Alerts</label>
            <select
              value={riskFilter}
              onChange={(e) => {
                setRiskFilter(e.target.value);
                setPage(1);
              }}
              className="w-full text-xs border border-slate-300 rounded-lg px-2.5 py-2 bg-white"
            >
              <option value="all">All Risk Levels</option>
              <option value="SUSPICIOUS">Suspicious Activity</option>
              <option value="HIGH_RISK">High-Risk Alerts</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-500 uppercase mb-1">Search Candidate</label>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setPage(1);
                }}
                placeholder="Name, Reg ID, Hall Ticket, Class..."
                className="w-full text-xs border border-slate-300 rounded-lg pl-8 pr-2.5 py-2"
              />
            </div>
          </div>
        </div>
      </div>

      {errorMsg && (
        <div className="bg-red-50 border border-red-200 text-red-800 text-xs font-medium px-4 py-3 rounded-xl">
          {errorMsg}
        </div>
      )}

      {subView === 'overview' && (
        <div className="space-y-5">
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-5 gap-3">
            {[
              { label: 'Eligible Candidates', value: stats.totalEligible, color: 'text-slate-900', bg: 'bg-white' },
              { label: 'Video Connected', value: stats.videoConnected, color: 'text-emerald-700', bg: 'bg-emerald-50/60' },
              { label: 'Camera Disconnected', value: stats.cameraDisconnected, color: 'text-red-700', bg: 'bg-red-50/60' },
              { label: 'Screens Active', value: stats.screenSharingActive ?? 0, color: 'text-sky-700', bg: 'bg-sky-50/60' },
              { label: 'Screen Interrupts', value: stats.screenShareInterrupted ?? 0, color: 'text-rose-700', bg: 'bg-rose-50/60' },
              { label: 'Screen N/A (Mobile)', value: stats.screenSharingUnavailable ?? 0, color: 'text-slate-700', bg: 'bg-slate-50' },
              { label: 'Currently Writing', value: stats.currentlyWriting, color: 'text-blue-700', bg: 'bg-blue-50/60' },
              { label: 'Submitted', value: stats.submitted, color: 'text-indigo-700', bg: 'bg-indigo-50/60' },
              { label: 'Pending Alerts', value: stats.pendingActivityAlerts, color: 'text-amber-700', bg: 'bg-amber-50/60' },
              { label: 'Active Audio Calls', value: stats.activeAudioCalls, color: 'text-teal-700', bg: 'bg-teal-50/60' }
            ].map((card) => (
              <div key={card.label} className={`${card.bg} border border-slate-200 rounded-xl p-3.5 shadow-sm`}>
                <div className="text-[11px] font-semibold text-slate-500">{card.label}</div>
                <div className={`text-2xl font-extrabold mt-1 ${card.color}`}>{card.value}</div>
              </div>
            ))}
          </div>

          <div className="bg-white border border-slate-200 rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-slate-600">Monitoring Capability Breakdown:</span>
            <div className="flex flex-wrap items-center gap-2">
              <span className="px-2.5 py-1 rounded-full bg-slate-100 text-slate-700 font-semibold">
                Desktop (Camera + Screen): {stats.desktopStudents ?? 0}
              </span>
              <span className="px-2.5 py-1 rounded-full bg-sky-50 text-sky-800 border border-sky-200 font-semibold">
                Mobile Browser (Camera Only • Screen N/A): {stats.mobileBrowserStudents ?? 0}
              </span>
              <span className="px-2.5 py-1 rounded-full bg-violet-50 text-violet-800 border border-violet-200 font-semibold">
                Android App (Camera + Native Screen Capture): {stats.androidAppStudents ?? 0}
              </span>
            </div>
          </div>

          {students.some((s) => s.screenShareStatus === 'INTERRUPTED' || s.screenShareStatus === 'DENIED') && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900">
              <div className="flex items-center gap-2 font-semibold">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                <span>
                  Screen sharing interruptions or permission denials detected for{' '}
                  {students.filter((s) => s.screenShareStatus === 'INTERRUPTED' || s.screenShareStatus === 'DENIED').length}{' '}
                  student(s) on this page.
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setScreenShareFilter('INTERRUPTED_OR_STOPPED');
                  setSubView('grid');
                }}
                className="font-bold text-amber-900 underline hover:no-underline"
              >
                Filter Interrupted Screens →
              </button>
            </div>
          )}

          <div className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-800 flex items-center gap-2">
                <Users className="w-4 h-4 text-slate-500" />
                Live Candidate Roster ({totalStudents})
              </h3>
              <button
                type="button"
                onClick={() => setSubView('grid')}
                className="text-xs font-semibold text-blue-600 hover:underline"
              >
                Open Live Video Grid →
              </button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-slate-500 uppercase text-[11px]">
                  <tr>
                    <th className="py-2.5 px-4">Student</th>
                    <th className="py-2.5 px-3">Class &amp; Slot</th>
                    <th className="py-2.5 px-3">Exam Status</th>
                    <th className="py-2.5 px-3">Video &amp; Camera</th>
                    <th className="py-2.5 px-3">Screen Share &amp; Quality</th>
                    <th className="py-2.5 px-3">Alerts</th>
                    <th className="py-2.5 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {students.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-8 text-center text-slate-400">
                        No candidates match the current filters.
                      </td>
                    </tr>
                  ) : (
                    students.map((st) => {
                      const screenBadge = getScreenBadgeMeta(st.screenShareStatus, st.monitoringPlatform);
                      const platformBadge = getPlatformBadgeMeta(st.monitoringPlatform, st.deviceInfo);
                      const micBadge = getMicrophoneBadgeMeta(st.microphoneStatus || st.micPermissionStatus);
                      const quality = store.getQuality(st.candidateId) !== 'UNKNOWN'
                        ? store.getQuality(st.candidateId)
                        : st.connectionQuality || 'UNKNOWN';
                      return (
                        <tr key={st.candidateId} className="hover:bg-slate-50/80">
                          <td className="py-2.5 px-4">
                            <div className="font-bold text-slate-900">{st.fullName}</div>
                            <div className="text-[11px] text-slate-500">
                              {st.registrationId} {st.hallTicketNumber ? `• HT: ${st.hallTicketNumber}` : ''}
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-1">
                              <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${platformBadge.cls}`}>
                                {platformBadge.label}
                              </span>
                              {st.browserInfo?.name && (
                                <span className="text-[10px] text-slate-400">
                                  {st.browserInfo.name}
                                  {st.browserInfo?.os ? ` (${st.browserInfo.os})` : ''}
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-2.5 px-3">
                            <div className="font-semibold text-slate-700">Class {st.studentClass}</div>
                            <div className="text-[11px] text-slate-400">{st.slotLabel}</div>
                          </td>
                          <td className="py-2.5 px-3">
                            <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-slate-100 text-slate-700">
                              {st.examStatus}
                            </span>
                          </td>
                          <td className="py-2.5 px-3">
                            <div className="flex flex-col items-start gap-1">
                              <span
                                className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                                  st.connectionStatus === 'CONNECTED'
                                    ? 'bg-emerald-100 text-emerald-800'
                                    : st.connectionStatus === 'RECONNECTING'
                                      ? 'bg-amber-100 text-amber-800'
                                      : 'bg-slate-100 text-slate-600'
                                }`}
                              >
                                {st.connectionStatus} ({st.cameraStatus})
                              </span>
                              <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${micBadge.cls}`}>
                                {micBadge.label}
                              </span>
                            </div>
                          </td>
                          <td className="py-2.5 px-3">
                            <div className="flex flex-col items-start gap-1">
                              <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${screenBadge.cls}`}>
                                {screenBadge.label}
                                {st.screenShareInterruptions ? ` (${st.screenShareInterruptions}x)` : ''}
                              </span>
                              <span className="text-[10px] text-slate-500 font-medium">
                                {platformBadge.capabilitySummary}
                              </span>
                              {quality !== 'UNKNOWN' && (
                                <span className="text-[10px] font-semibold text-slate-500">
                                  Quality: {quality}
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-2.5 px-3">
                            {st.pendingAlerts > 0 || (st.riskScore ?? 0) > 0 ? (
                              <div className="flex flex-col items-start gap-1">
                                <span
                                  className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${
                                    st.riskLevel === 'CRITICAL' || st.riskLevel === 'HIGH'
                                      ? 'bg-red-100 text-red-700'
                                      : st.riskLevel === 'MEDIUM'
                                        ? 'bg-amber-100 text-amber-800'
                                        : 'bg-slate-100 text-slate-700'
                                  }`}
                                >
                                  Risk {st.riskScore ?? 0} ({st.riskLevel || 'LOW'})
                                </span>
                                {st.pendingAlerts > 0 && (
                                  <span className="text-[10px] font-semibold text-red-600">
                                    {st.pendingAlerts} Violation Alert{st.pendingAlerts === 1 ? '' : 's'}
                                  </span>
                                )}
                              </div>
                            ) : (
                              <span className="text-slate-400">0</span>
                            )}
                          </td>
                          <td className="py-2.5 px-4 text-right space-x-1.5">
                            <button
                              type="button"
                              onClick={() => handleOpenStudentById(st.candidateId, 'individual')}
                              className="px-2.5 py-1 rounded bg-slate-900 text-white font-semibold hover:bg-slate-800"
                            >
                              VIEW STUDENT
                            </button>
                            <button
                              type="button"
                              onClick={() => handleOpenStudentById(st.candidateId, 'communication')}
                              className="px-2.5 py-1 rounded bg-blue-50 text-blue-700 font-semibold hover:bg-blue-100"
                            >
                              Message
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRequestAudioCallById(st.candidateId)}
                              className="px-2.5 py-1 rounded bg-emerald-50 text-emerald-700 font-semibold hover:bg-emerald-100"
                            >
                              Audio
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <SfuDiagnosticsPanel />
        </div>
      )}

      {subView === 'grid' && (
        <LiveGridSection
          gridStreamMode={gridStreamMode}
          onChangeGridStreamMode={setGridStreamMode}
          onOpenStudent={handleOpenStudentById}
          onRequestAudioCall={handleRequestAudioCallById}
          onRetryMedia={handleRetryStudentMedia}
          page={page}
          totalPages={totalPages}
          totalStudents={totalStudents}
          onPrevPage={handlePrevPage}
          onNextPage={handleNextPage}
        />
      )}

      {subView === 'individual' && (
        <IndividualStudentView
          selectedStudentId={selectedStudentId}
          individualStreamMode={individualStreamMode}
          setIndividualStreamMode={setIndividualStreamMode}
          callBusy={callBusy}
          resettingCandidateId={resettingCandidateId}
          onRequestAudioCall={handleRequestAudioCallById}
          onOpenIntervention={handleOpenIntervention}
          onResetExamAttempt={handleResetExamAttempt}
          studentDetail={studentDetail}
          studentEvents={studentEvents}
          messages={messages}
          messageInput={messageInput}
          setMessageInput={setMessageInput}
          sendingMessage={sendingMessage}
          onSendMessage={handleSendMessage}
        />
      )}

      {subView === 'communication' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          <div className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
            <div className="p-3.5 border-b border-slate-200 text-xs font-bold text-slate-800">
              Select Authorized Candidate ({students.length})
            </div>
            <div className="max-h-[480px] overflow-y-auto divide-y divide-slate-100">
              {students.map((st) => (
                <button
                  key={st.candidateId}
                  type="button"
                  onClick={() => setSelectedStudentId(st.candidateId)}
                  className={`w-full text-left p-3 text-xs flex items-center justify-between hover:bg-slate-50 ${
                    selectedStudentId === st.candidateId ? 'bg-blue-50/70 font-semibold' : ''
                  }`}
                >
                  <div>
                    <div className="text-slate-900 font-bold">{st.fullName}</div>
                    <div className="text-[11px] text-slate-500">
                      {st.registrationId} • Class {st.studentClass}
                    </div>
                  </div>
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">
                    {st.connectionStatus}
                  </span>
                </button>
              ))}
            </div>
          </div>

          <div className="lg:col-span-2 bg-white border border-slate-200 rounded-xl shadow-sm flex flex-col h-[530px]">
            <div className="p-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <div className="text-sm font-bold text-slate-900">
                  {selectedStudentFromRoster?.fullName || 'Select a Candidate'}
                </div>
                <div className="text-xs text-slate-500">
                  {selectedStudentFromRoster?.registrationId} • Connection: {selectedStudentFromRoster?.connectionStatus || '—'}
                </div>
              </div>
              {selectedStudentFromRoster && (
                <button
                  type="button"
                  onClick={() => handleOpenStudentById(selectedStudentFromRoster.candidateId, 'individual')}
                  className="text-xs font-semibold text-blue-600 hover:underline"
                >
                  Open Live Video →
                </button>
              )}
            </div>

            {selectedStudentFromRoster?.screenShareStatus === 'INTERRUPTED' && (
              <div className="bg-red-50 border-b border-red-200 px-4 py-2 text-xs text-red-800 font-semibold flex items-center gap-2">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                Student screen share interrupted. Contact student immediately.
              </div>
            )}
            <div className="p-3 border-b border-slate-100 bg-slate-50 flex flex-wrap gap-1.5">
              {PRESET_MESSAGES.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => handleSendMessage(preset)}
                  className="text-xs bg-white border border-slate-200 hover:border-blue-500 text-slate-700 px-2.5 py-1 rounded-lg"
                >
                  {preset}
                </button>
              ))}
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-2.5 bg-slate-50/40">
              {messages.length === 0 ? (
                <div className="text-xs text-slate-400 text-center py-16">
                  No messages in this conversation yet. Select a quick instruction above or send a message below.
                </div>
              ) : (
                messages.map((m) => (
                  <div
                    key={m.id}
                    className={`max-w-[75%] rounded-xl p-3 text-xs ${
                      m.sender_role === 'ADMIN' ? 'ml-auto bg-slate-900 text-white' : 'mr-auto bg-white border border-slate-200 text-slate-800'
                    }`}
                  >
                    <div className="text-[10px] opacity-75 mb-1 flex items-center justify-between gap-3">
                      <span className="font-bold">{m.sender_role === 'ADMIN' ? 'Invigilator' : 'Student'}</span>
                      <span>
                        {formatTimestamp(m.created_at)} • {m.delivery_status}
                      </span>
                    </div>
                    <div>{m.message_text}</div>
                  </div>
                ))
              )}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleSendMessage();
              }}
              className="p-3.5 border-t border-slate-200 flex gap-2"
            >
              <input
                type="text"
                value={messageInput}
                onChange={(e) => setMessageInput(e.target.value)}
                placeholder="Write a real-time message to the student..."
                className="flex-1 text-xs border border-slate-300 rounded-lg px-3 py-2"
              />
              <button
                type="submit"
                disabled={sendingMessage || !messageInput.trim() || !selectedStudentId}
                className="bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-xs font-bold px-4 py-2 rounded-lg flex items-center gap-1.5"
              >
                <Send className="w-3.5 h-3.5" />
                Send Message
              </button>
            </form>
          </div>
        </div>
      )}

      {subView === 'security' && (
        <ProctoringSecurityPanel examId={selectedExamId} refreshTrigger={securityRefreshTick} />
      )}

      {subView === 'history' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <div className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 font-bold text-xs text-slate-800 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-blue-600" />
              Administrative Intervention Log ({activityHistory.length})
            </div>
            <div className="max-h-[460px] overflow-y-auto divide-y divide-slate-100 text-xs">
              {activityHistory.length === 0 ? (
                <div className="p-8 text-center text-slate-400">No administrative interventions recorded yet.</div>
              ) : (
                activityHistory.map((act) => (
                  <div key={act.id} className="p-3.5 flex items-start justify-between gap-3">
                    <div>
                      <div className="font-bold text-slate-900">{act.action_type}</div>
                      <div className="text-slate-500 text-[11px]">
                        Admin: {act.admin?.name || 'Invigilator'} • Student:{' '}
                        {act.candidate ? `${act.candidate.full_name} (${act.candidate.registration_id})` : '—'}
                      </div>
                      {act.reason && <div className="text-slate-600 text-[11px] mt-0.5">Reason: {act.reason}</div>}
                    </div>
                    <span className="text-[11px] text-slate-400 shrink-0">{formatTimestamp(act.created_at)}</span>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 font-bold text-xs text-slate-800 flex items-center gap-2">
              <Clock className="w-4 h-4 text-emerald-600" />
              Two-Way Audio Call History ({callsHistory.length})
            </div>
            <div className="max-h-[460px] overflow-y-auto divide-y divide-slate-100 text-xs">
              {callsHistory.length === 0 ? (
                <div className="p-8 text-center text-slate-400">No two-way audio calls initiated yet.</div>
              ) : (
                callsHistory.map((c) => (
                  <div key={c.id} className="p-3.5 flex items-center justify-between gap-3">
                    <div>
                      <div className="font-bold text-slate-900">
                        Status: {c.call_status} {c.ended_by ? `(Ended by ${c.ended_by})` : ''}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        Requested: {formatTimestamp(c.requested_at)} • Duration:{' '}
                        {typeof c.duration_seconds === 'number' ? `${c.duration_seconds}s` : '—'}
                      </div>
                    </div>
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-700">
                      {c.call_status}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {liveFeed.length > 0 && subView === 'overview' && (
        <div className="bg-slate-900 text-slate-100 rounded-xl px-4 py-2.5 text-xs flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-red-400 animate-pulse" />
            <strong>Latest Live Signal:</strong>
            <span>{liveFeed[0].title}</span>
            {liveFeed[0].detail && <span className="text-slate-400">— {liveFeed[0].detail}</span>}
          </div>
          <button
            type="button"
            onClick={() => setSubView('security')}
            className="text-sky-300 font-semibold hover:underline"
          >
            Open Security Alerts Panel →
          </button>
        </div>
      )}

      {interventionModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <form
            onSubmit={handleSubmitIntervention}
            className="bg-white rounded-xl border border-slate-200 shadow-xl max-w-md w-full p-5 space-y-4"
          >
            <div>
              <h4 className="text-sm font-bold text-slate-900">
                {interventionModal.type === 'WARN' && 'Send Real-Time Warning'}
                {interventionModal.type === 'PAUSE' && 'Pause Student Examination'}
                {interventionModal.type === 'RESUME' && 'Resume Student Examination'}
                {interventionModal.type === 'FORCE_SUBMIT' && 'Force Submit Examination'}
                {interventionModal.type === 'TERMINATE' && 'Terminate Examination (Permanent)'}
              </h4>
              <p className="text-xs text-slate-500 mt-1">
                Candidate: <strong>{interventionModal.student.fullName}</strong> ({interventionModal.student.registrationId})
              </p>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                {interventionModal.type === 'WARN' ? 'Warning Message *' : interventionModal.type === 'RESUME' ? 'Resume Note (Optional)' : 'Audit Reason (Required) *'}
              </label>
              <textarea
                rows={3}
                value={interventionInput}
                onChange={(e) => setInterventionInput(e.target.value)}
                placeholder={
                  interventionModal.type === 'WARN'
                    ? 'e.g., Please keep your face and hands clearly visible on camera.'
                    : 'Enter a specific invigilation reason for the immutable audit log...'
                }
                className="w-full text-xs border border-slate-300 rounded-lg px-3 py-2"
              />
            </div>

            {interventionError && (
              <div className="text-xs text-red-600 font-semibold">{interventionError}</div>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={interventionBusy}
                onClick={() => setInterventionModal(null)}
                className="px-3.5 py-2 rounded-lg border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={interventionBusy}
                className={`px-4 py-2 rounded-lg text-xs font-bold text-white ${
                  interventionModal.type === 'TERMINATE' ? 'bg-red-600 hover:bg-red-700' : 'bg-slate-900 hover:bg-slate-800'
                }`}
              >
                {interventionBusy ? 'Applying...' : 'Confirm Action'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

export function LiveInvigilationPage({ onSync }: { onSync?: (status: 'connected' | 'offline' | 'reconnecting') => void }) {
  return (
    <InvigilationStoreProvider>
      <LiveInvigilationPageInner onSync={onSync} />
    </InvigilationStoreProvider>
  );
}
