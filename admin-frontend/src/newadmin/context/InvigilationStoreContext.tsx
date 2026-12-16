import React, {
  createContext,
  useContext,
  useEffect,
  useRef,
  useSyncExternalStore
} from 'react';
import {
  createAdminPeerConnection,
  createSerialQueue,
  completeAdminSfuAnswer,
  type ResolvedSfuTrackMeta
} from '../lib/cloudflareAdminSfu';
import {
  createAdminSfuSession,
  discoverAdminSfuTracks,
  subscribeAdminSfuTracks,
  renegotiateAdminSfuSession,
  closeAdminSfuTracks,
  disconnectAdminSfuSession
} from '../../services/liveInvigilation';
import { getActiveApiBaseUrl } from '../../services/apiClient';
import type {
  MediaStoreMetrics,
  PerStudentMediaState,
  RosterStudent,
  SfuDiagnosticEntry,
  SfuDiagnosticEventType,
  SfuTrackKind,
  StreamViewMode,
  StudentTrackLifecycleState,
  SubView
} from '../types/liveInvigilation';

export const MAX_ACTIVE_VIDEO_SLOTS = 24;
const STUDENT_RETRY_BASE_MS = 1200;
const STUDENT_RETRY_MAX_MS = 30000;
const STUDENT_RETRY_MAX_ATTEMPTS = 6;
const ADMIN_SESSION_RETRY_BASE_MS = 1200;
const ADMIN_SESSION_RETRY_MAX_MS = 25000;
const ADMIN_SESSION_RETRY_MAX_ATTEMPTS = 6;
const MAX_DIAGNOSTIC_ENTRIES = 200;

function computeBackoffWithJitter(attempt: number, baseMs: number, maxMs: number): number {
  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt)));
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.min(maxMs, Math.round(exp * jitter));
}

function shallowEqualPublishedTracks(
  a?: RosterStudent['publishedTracks'],
  b?: RosterStudent['publishedTracks']
): boolean {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  for (const kind of ['camera', 'screen', 'microphone']) {
    const ta = a[kind];
    const tb = b[kind];
    if (Boolean(ta) !== Boolean(tb)) return false;
    if (ta && tb) {
      if (ta.trackName !== tb.trackName || ta.mid !== tb.mid || ta.publishedAt !== tb.publishedAt) {
        return false;
      }
    }
  }
  return true;
}

function shallowEqualStudent(a: RosterStudent | undefined, b: RosterStudent): boolean {
  if (!a) return false;
  return (
    a.candidateId === b.candidateId &&
    a.fullName === b.fullName &&
    a.registrationId === b.registrationId &&
    a.studentClass === b.studentClass &&
    a.examStatus === b.examStatus &&
    a.presenceStage === b.presenceStage &&
    a.connectionStatus === b.connectionStatus &&
    a.cameraStatus === b.cameraStatus &&
    a.microphoneStatus === b.microphoneStatus &&
    a.screenShareStatus === b.screenShareStatus &&
    a.screenShareInterruptions === b.screenShareInterruptions &&
    a.connectionQuality === b.connectionQuality &&
    a.monitoringPlatform === b.monitoringPlatform &&
    a.pendingAlerts === b.pendingAlerts &&
    a.warningCount === b.warningCount &&
    a.riskScore === b.riskScore &&
    a.riskLevel === b.riskLevel &&
    a.lastHeartbeatAt === b.lastHeartbeatAt &&
    a.liveSessionId === b.liveSessionId &&
    a.activeCall?.call_status === b.activeCall?.call_status &&
    a.activeCall?.id === b.activeCall?.id &&
    shallowEqualPublishedTracks(a.publishedTracks, b.publishedTracks)
  );
}

function deriveOverallState(
  camState: StudentTrackLifecycleState,
  scrState: StudentTrackLifecycleState
): StudentTrackLifecycleState {
  if (camState === 'RECOVERING' || scrState === 'RECOVERING') return 'RECOVERING';
  if (camState === 'CONNECTED' || scrState === 'CONNECTED') return 'CONNECTED';
  if (camState === 'CONNECTING' || scrState === 'CONNECTING') return 'CONNECTING';
  if (camState === 'FAILED' && (scrState === 'FAILED' || scrState === 'IDLE' || scrState === 'OFFLINE')) return 'FAILED';
  if (scrState === 'FAILED') return 'FAILED';
  if (camState === 'OFFLINE' || scrState === 'OFFLINE') return 'OFFLINE';
  return 'IDLE';
}

function createInitialMediaState(candidateId: string): PerStudentMediaState {
  return {
    candidateId,
    cameraStream: undefined,
    screenStream: undefined,
    cameraState: 'IDLE',
    screenState: 'IDLE',
    overallState: 'IDLE',
    retryCount: 0,
    nextRetryAt: null,
    lastError: null,
    cameraMid: null,
    screenMid: null,
    lastSubscribedAt: null,
    lastFrameAt: null
  };
}

export interface SyncViewportParams {
  enabled: boolean;
  sfuConfigured: boolean;
  examId: string;
  subView: SubView;
  selectedStudentId: string;
  gridStreamMode: StreamViewMode;
  individualStreamMode: StreamViewMode;
}

export interface InvigilationStoreApi {
  // Store read/subscribe methods for useSyncExternalStore
  subscribeVisibleIds: (listener: () => void) => () => void;
  getVisibleIds: () => string[];
  subscribeStudent: (candidateId: string, listener: () => void) => () => void;
  getStudent: (candidateId: string) => RosterStudent | undefined;
  subscribeMedia: (candidateId: string, listener: () => void) => () => void;
  getMedia: (candidateId: string) => PerStudentMediaState;
  subscribeQuality: (candidateId: string, listener: () => void) => () => void;
  getQuality: (candidateId: string) => string;
  subscribeMetrics: (listener: () => void) => () => void;
  getMetrics: () => MediaStoreMetrics;
  subscribeDiagnostics: (listener: () => void) => () => void;
  getDiagnostics: () => SfuDiagnosticEntry[];

  // Actions
  setIceServers: (servers: RTCIceServer[]) => void;
  applyRosterSnapshot: (
    students: RosterStudent[],
    syncSeq: number,
    options?: { allowRemoveMissing?: boolean; resetOrder?: boolean }
  ) => void;
  applySocketEvent: (kind: string, payload: unknown, hooks?: { onRefreshNeeded?: () => void }) => void;
  syncViewportSubscriptions: (params: SyncViewportParams) => void;
  retryStudentMedia: (candidateId: string) => void;
  resetAllMedia: (notifyBackend?: boolean) => Promise<void>;
  reconcileAfterSocketReconnect: (examId: string) => Promise<void>;
  dispose: () => void;
}

function createInvigilationStore(): InvigilationStoreApi {
  // --- Store 1: Student Roster ---
  const rosterById = new Map<string, RosterStudent>();
  const seqByStudent = new Map<string, number>();
  let visibleIds: string[] = [];
  const visibleIdsListeners = new Set<() => void>();
  const studentListeners = new Map<string, Set<() => void>>();

  // --- Store 2: Per-Student Media Connections ---
  const mediaById = new Map<string, PerStudentMediaState>();
  const defaultMediaCache = new Map<string, PerStudentMediaState>();
  const mediaListeners = new Map<string, Set<() => void>>();
  const qualityById = new Map<string, string>();
  const qualityListeners = new Map<string, Set<() => void>>();

  // --- Store 3: Metrics & Structured Diagnostics ---
  let diagnostics: SfuDiagnosticEntry[] = [];
  const diagnosticsListeners = new Set<() => void>();
  let lastSyncSeq = 0;
  let metrics: MediaStoreMetrics = {
    adminSfuStatus: 'DISCONNECTED',
    adminSessionId: '',
    activeVideoSlots: 0,
    maxVideoSlots: MAX_ACTIVE_VIDEO_SLOTS,
    activeStudentsCount: 0,
    capacityReached: false,
    lastSyncSeq: 0
  };
  const metricsListeners = new Set<() => void>();

  // --- WebRTC & Cloudflare Admin SFU Transport State ---
  let adminPc: RTCPeerConnection | null = null;
  let adminSessionId = '';
  let adminExamId = '';
  let adminIceServers: RTCIceServer[] = [];
  let creatingSessionPromise: Promise<string> | null = null;
  const sdpQueue = createSerialQueue();
  const midMetaMap = new Map<string, ResolvedSfuTrackMeta>();
  const subscribedSigBySlot = new Map<string, string>();
  const inFlightSlots = new Set<string>();
  const slotMidMap = new Map<string, string>();
  const slotLastTouchedAt = new Map<string, number>();
  const retryByStudent = new Map<string, { attempt: number; timer: ReturnType<typeof setTimeout> | null }>();
  const inboundStatsByMid = new Map<string, { frames: number; bytes: number; stagnantTicks: number }>();

  let adminDisconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let adminReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let adminSessionRetryCount = 0;
  let unmounted = false;
  let healthLoopTimer: ReturnType<typeof setInterval> | null = null;
  let visibilityBound = false;

  let currentViewport: SyncViewportParams = {
    enabled: false,
    sfuConfigured: false,
    examId: '',
    subView: 'overview',
    selectedStudentId: '',
    gridStreamMode: 'both',
    individualStreamMode: 'both'
  };
  let lastAuditedIndividualKey = '';

  const notifySet = (set?: Set<() => void>) => {
    if (!set) return;
    for (const cb of Array.from(set)) {
      cb();
    }
  };

  const countActiveVideoSlots = () => {
    let count = 0;
    for (const st of mediaById.values()) {
      if (st.cameraStream) count += 1;
      if (st.screenStream) count += 1;
    }
    return count;
  };

  const refreshMetrics = (statusOverride?: MediaStoreMetrics['adminSfuStatus']) => {
    const activeVideoSlots = countActiveVideoSlots();
    const activeStudentsCount = rosterById.size;
    const nextStatus = statusOverride ?? metrics.adminSfuStatus;
    const capacityReached = activeVideoSlots >= MAX_ACTIVE_VIDEO_SLOTS;
    if (
      metrics.adminSfuStatus === nextStatus &&
      metrics.adminSessionId === adminSessionId &&
      metrics.activeVideoSlots === activeVideoSlots &&
      metrics.activeStudentsCount === activeStudentsCount &&
      metrics.capacityReached === capacityReached &&
      metrics.lastSyncSeq === lastSyncSeq
    ) {
      return;
    }
    metrics = {
      adminSfuStatus: nextStatus,
      adminSessionId,
      activeVideoSlots,
      maxVideoSlots: MAX_ACTIVE_VIDEO_SLOTS,
      activeStudentsCount,
      capacityReached,
      lastSyncSeq
    };
    notifySet(metricsListeners);
  };

  const recordDiagnostic = (
    eventType: SfuDiagnosticEventType,
    {
      studentId = null,
      publicationId = null,
      connectionState = metrics.adminSfuStatus,
      detail = undefined
    }: {
      studentId?: string | null;
      publicationId?: string | null;
      connectionState?: string;
      detail?: string;
    } = {}
  ) => {
    const entry: SfuDiagnosticEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      eventType,
      studentId,
      sessionId: adminSessionId || null,
      publicationId,
      connectionState,
      detail
    };
    diagnostics = [entry, ...diagnostics].slice(0, MAX_DIAGNOSTIC_ENTRIES);
    notifySet(diagnosticsListeners);
  };

  const updateStudentMedia = (
    candidateId: string,
    updater: (prev: PerStudentMediaState) => Partial<PerStudentMediaState> | null
  ) => {
    const prev = mediaById.get(candidateId) || createInitialMediaState(candidateId);
    const patch = updater(prev);
    if (!patch) return;
    const merged: PerStudentMediaState = { ...prev, ...patch };
    merged.overallState = deriveOverallState(merged.cameraState, merged.screenState);
    if (
      prev.cameraStream === merged.cameraStream &&
      prev.screenStream === merged.screenStream &&
      prev.cameraState === merged.cameraState &&
      prev.screenState === merged.screenState &&
      prev.overallState === merged.overallState &&
      prev.retryCount === merged.retryCount &&
      prev.nextRetryAt === merged.nextRetryAt &&
      prev.lastError === merged.lastError &&
      prev.cameraMid === merged.cameraMid &&
      prev.screenMid === merged.screenMid
    ) {
      return;
    }
    mediaById.set(candidateId, merged);
    notifySet(mediaListeners.get(candidateId));
    refreshMetrics();
  };

  const updateQuality = (candidateId: string, quality: string) => {
    if (!candidateId || !quality) return;
    if (qualityById.get(candidateId) === quality) return;
    qualityById.set(candidateId, quality);
    notifySet(qualityListeners.get(candidateId));
  };

  const clearStudentRetry = (candidateId: string) => {
    const info = retryByStudent.get(candidateId);
    if (info?.timer) {
      clearTimeout(info.timer);
    }
    retryByStudent.delete(candidateId);
  };

  const detachSlotTracking = (slotKey: string): string | undefined => {
    subscribedSigBySlot.delete(slotKey);
    slotLastTouchedAt.delete(slotKey);
    const mid = slotMidMap.get(slotKey);
    if (mid) {
      inboundStatsByMid.delete(mid);
      midMetaMap.delete(mid);
      slotMidMap.delete(slotKey);
    }
    return mid;
  };

  const clearSlotStreamAndSig = (candidateId: string, kind: SfuTrackKind, nextState: StudentTrackLifecycleState = 'OFFLINE') => {
    detachSlotTracking(`${candidateId}:${kind}`);
    updateStudentMedia(candidateId, (prev) => {
      if (kind === 'camera') {
        if (!prev.cameraStream && prev.cameraState === nextState) return null;
        return { cameraStream: undefined, cameraState: nextState, cameraMid: null };
      }
      if (!prev.screenStream && prev.screenState === nextState) return null;
      return { screenStream: undefined, screenState: nextState, screenMid: null };
    });
  };

  const closeSpecificMidsOnSfu = (mids: string[]) => {
    const cleanMids = mids.filter(Boolean);
    if (cleanMids.length === 0) return;
    // Disassociate closing mids synchronously so Chrome ontrack never re-binds zombie transceivers on later SDP offers
    for (const mid of cleanMids) {
      inboundStatsByMid.delete(mid);
      midMetaMap.delete(mid);
    }
    if (!adminSessionId) return;
    const targetSess = adminSessionId;
    void sdpQueue(async () => {
      if (unmounted || adminSessionId !== targetSess || !adminPc || adminPc.signalingState === 'closed') return;
      try {
        for (const mid of cleanMids) {
          const tr = adminPc.getTransceivers().find((t) => String(t.mid) === String(mid));
          if (tr && typeof tr.stop === 'function') {
            try {
              tr.stop();
            } catch {
              // Ignore
            }
          }
        }
        const closeRes = await closeAdminSfuTracks({
          adminSessionId: targetSess,
          tracks: cleanMids.map((m) => ({ mid: m })),
          force: true
        });
        if (closeRes?.sessionDescription?.sdp && adminPc && (adminPc.signalingState as string) !== 'closed') {
          await completeAdminSfuAnswer({
            pc: adminPc,
            sessionDescription: closeRes.sessionDescription,
            requiresImmediateRenegotiation: Boolean(closeRes.requiresImmediateRenegotiation),
            renegotiateFn: (desc) =>
              renegotiateAdminSfuSession({
                adminSessionId: targetSess,
                sessionDescription: desc
              })
          });
        }
      } catch {
        // Non-blocking cleanup
      }
    });
  };

  const resetAllMedia = async (notifyBackend = true) => {
    if (adminDisconnectTimer) {
      clearTimeout(adminDisconnectTimer);
      adminDisconnectTimer = null;
    }
    if (adminReconnectTimer) {
      clearTimeout(adminReconnectTimer);
      adminReconnectTimer = null;
    }
    for (const cid of Array.from(retryByStudent.keys())) {
      clearStudentRetry(cid);
    }
    const oldSessionId = adminSessionId;
    adminSessionId = '';
    adminExamId = '';
    creatingSessionPromise = null;
    if (adminPc) {
      try {
        adminPc.oniceconnectionstatechange = null;
        adminPc.onconnectionstatechange = null;
        adminPc.ontrack = null;
        adminPc.close();
      } catch {
        // Ignore
      }
      adminPc = null;
    }
    midMetaMap.clear();
    subscribedSigBySlot.clear();
    slotMidMap.clear();
    slotLastTouchedAt.clear();
    inboundStatsByMid.clear();

    for (const cid of Array.from(mediaById.keys())) {
      updateStudentMedia(cid, () => ({
        cameraStream: undefined,
        screenStream: undefined,
        cameraState: 'IDLE',
        screenState: 'IDLE',
        cameraMid: null,
        screenMid: null,
        retryCount: 0,
        nextRetryAt: null
      }));
    }
    refreshMetrics('DISCONNECTED');
    if (notifyBackend && oldSessionId) {
      await disconnectAdminSfuSession({ adminSessionId: oldSessionId }).catch(() => {});
    }
  };

  const scheduleStudentRecovery = (candidateId: string, reason: string) => {
    if (unmounted) return;
    const prevRetry = retryByStudent.get(candidateId) || { attempt: 0, timer: null };
    if (prevRetry.timer) return; // Already scheduled
    if (prevRetry.attempt >= STUDENT_RETRY_MAX_ATTEMPTS) {
      updateStudentMedia(candidateId, () => ({
        cameraState: 'FAILED',
        screenState: 'FAILED',
        lastError: `Recovery limit reached (${reason})`,
        nextRetryAt: null
      }));
      recordDiagnostic('SUBSCRIPTION_FAILED', {
        studentId: candidateId,
        detail: `Max retries (${STUDENT_RETRY_MAX_ATTEMPTS}) exhausted: ${reason}`
      });
      return;
    }
    const delayMs = computeBackoffWithJitter(prevRetry.attempt, STUDENT_RETRY_BASE_MS, STUDENT_RETRY_MAX_MS);
    const nextAttempt = prevRetry.attempt + 1;
    const nextRetryAt = Date.now() + delayMs;
    updateStudentMedia(candidateId, (prev) => ({
      cameraState: prev.cameraStream ? prev.cameraState : 'RECOVERING',
      screenState: prev.screenStream ? prev.screenState : 'RECOVERING',
      retryCount: nextAttempt,
      nextRetryAt,
      lastError: reason
    }));
    recordDiagnostic('RECONNECT_STARTED', {
      studentId: candidateId,
      detail: `Attempt ${nextAttempt}/${STUDENT_RETRY_MAX_ATTEMPTS} in ${delayMs}ms (${reason})`
    });

    const timer = setTimeout(() => {
      const rec = retryByStudent.get(candidateId);
      if (rec) rec.timer = null;
      if (unmounted) return;
      subscribedSigBySlot.delete(`${candidateId}:camera`);
      subscribedSigBySlot.delete(`${candidateId}:screen`);
      processMissingSubscriptions();
    }, delayMs);
    retryByStudent.set(candidateId, { attempt: nextAttempt, timer });
  };

  const scheduleAdminSessionRebuild = (reason: string) => {
    if (unmounted || adminReconnectTimer) return;
    if (adminSessionRetryCount >= ADMIN_SESSION_RETRY_MAX_ATTEMPTS) {
      refreshMetrics('FAILED');
      recordDiagnostic('SUBSCRIPTION_FAILED', {
        detail: `Admin SFU session rebuild limit (${ADMIN_SESSION_RETRY_MAX_ATTEMPTS}) reached: ${reason}`
      });
      return;
    }
    const delayMs = computeBackoffWithJitter(
      adminSessionRetryCount,
      ADMIN_SESSION_RETRY_BASE_MS,
      ADMIN_SESSION_RETRY_MAX_MS
    );
    adminSessionRetryCount += 1;
    refreshMetrics('RECONNECTING');
    recordDiagnostic('RECONNECT_STARTED', {
      detail: `Admin SFU rebuild #${adminSessionRetryCount} in ${delayMs}ms (${reason})`
    });

    adminReconnectTimer = setTimeout(async () => {
      adminReconnectTimer = null;
      if (unmounted) return;
      await resetAllMedia(true);
      if (!unmounted && currentViewport.enabled && currentViewport.sfuConfigured && currentViewport.examId) {
        processMissingSubscriptions();
      }
    }, delayMs);
  };

  const ensureAdminSfuConnection = async (examId: string): Promise<string> => {
    if (
      adminSessionId &&
      adminExamId === examId &&
      adminPc &&
      adminPc.signalingState !== 'closed' &&
      adminPc.connectionState !== 'failed' &&
      adminPc.connectionState !== 'closed'
    ) {
      return adminSessionId;
    }
    if (creatingSessionPromise) {
      return creatingSessionPromise;
    }

    const promise = (async () => {
      await resetAllMedia(true);
      refreshMetrics('CONNECTING');
      const res = await createAdminSfuSession({ examId });
      if (unmounted) {
        if (res?.adminSessionId) {
          disconnectAdminSfuSession({ adminSessionId: res.adminSessionId }).catch(() => {});
        }
        throw new Error('Store disposed');
      }
      if (!res?.adminSessionId) {
        throw new Error('Backend did not return Cloudflare adminSessionId');
      }

      const iceServers = Array.isArray(res?.iceServers) && res.iceServers.length
        ? (res.iceServers as RTCIceServer[])
        : adminIceServers;
      adminIceServers = iceServers;

      const pc = createAdminPeerConnection(iceServers);

      pc.ontrack = (event: RTCTrackEvent) => {
        if (
          event.track.readyState === 'ended' ||
          event.transceiver?.direction === 'stopped' ||
          event.transceiver?.currentDirection === 'stopped'
        ) {
          return;
        }
        const mid = event.transceiver?.mid !== undefined && event.transceiver?.mid !== null
          ? String(event.transceiver.mid)
          : null;
        const meta = mid ? midMetaMap.get(mid) : undefined;
        if (!meta?.studentId || !meta?.kind) return;
        const sid = meta.studentId;
        const kind = meta.kind as SfuTrackKind;
        if (kind !== 'camera' && kind !== 'screen') return;

        const slotKey = `${sid}:${kind}`;
        const existingMedia = mediaById.get(sid);
        const prevStream = kind === 'camera' ? existingMedia?.cameraStream : existingMedia?.screenStream;
        const prevTrack = prevStream?.getVideoTracks?.()[0];
        if (prevStream && prevTrack && prevTrack.id === event.track.id && prevTrack.readyState === 'live') {
          // Cloudflare regenerates a=msid across renegotiations: keep the existing MediaStream reference intact!
          return;
        }

        const inboundStream = new MediaStream([event.track]);
        slotLastTouchedAt.set(slotKey, Date.now());
        if (mid) slotMidMap.set(slotKey, mid);
        clearStudentRetry(sid);

        updateStudentMedia(sid, (prev) => ({
          ...(kind === 'camera'
            ? { cameraStream: inboundStream, cameraState: 'CONNECTED' as const, cameraMid: mid }
            : { screenStream: inboundStream, screenState: 'CONNECTED' as const, screenMid: mid }),
          retryCount: 0,
          nextRetryAt: null,
          lastError: null,
          lastSubscribedAt: Date.now()
        }));
        updateQuality(sid, 'GOOD');

        recordDiagnostic(kind === 'camera' ? 'CAMERA_SUBSCRIBED' : 'SCREEN_SUBSCRIBED', {
          studentId: sid,
          publicationId: meta.trackName || mid,
          connectionState: pc.connectionState || 'connected',
          detail: `mid=${mid}`
        });

        event.track.addEventListener(
          'ended',
          () => {
            const cur = mediaById.get(sid);
            const curStream = kind === 'camera' ? cur?.cameraStream : cur?.screenStream;
            if (curStream === inboundStream) {
              clearSlotStreamAndSig(sid, kind, 'OFFLINE');
              recordDiagnostic('TRACK_ENDED', {
                studentId: sid,
                publicationId: meta.trackName || mid,
                detail: `${kind} track ended cleanly`
              });
            }
          },
          { once: true }
        );
      };

      const handleConnState = () => {
        if (adminPc !== pc || unmounted) return;
        const iceState = pc.iceConnectionState;
        const connState = pc.connectionState;
        if (connState === 'connected' || iceState === 'connected' || iceState === 'completed') {
          if (adminDisconnectTimer) {
            clearTimeout(adminDisconnectTimer);
            adminDisconnectTimer = null;
          }
          adminSessionRetryCount = 0;
          refreshMetrics('CONNECTED');
          recordDiagnostic('SFU_CONNECTED', {
            connectionState: `${connState}/${iceState}`,
            detail: `PeerConnection active (${midMetaMap.size} mids)`
          });
        } else if (connState === 'disconnected' || iceState === 'disconnected') {
          refreshMetrics('RECONNECTING');
          if (!adminDisconnectTimer) {
            adminDisconnectTimer = setTimeout(() => {
              adminDisconnectTimer = null;
              if (
                adminPc === pc &&
                !unmounted &&
                ['disconnected', 'failed', 'closed'].includes(pc.iceConnectionState)
              ) {
                scheduleAdminSessionRebuild('ice_disconnected_timeout');
              }
            }, 4000);
          }
        } else if (connState === 'failed' || connState === 'closed' || iceState === 'failed' || iceState === 'closed') {
          scheduleAdminSessionRebuild(`ice_${iceState}_conn_${connState}`);
        }
      };

      pc.oniceconnectionstatechange = handleConnState;
      pc.onconnectionstatechange = handleConnState;

      adminPc = pc;
      adminSessionId = String(res.adminSessionId);
      adminExamId = examId;
      refreshMetrics('CONNECTING');
      recordDiagnostic('SFU_CONNECTED', {
        connectionState: 'SESSION_CREATED',
        detail: `Admin SFU session ${adminSessionId.slice(0, 10)} initialized`
      });
      return adminSessionId;
    })();

    creatingSessionPromise = promise;
    try {
      return await promise;
    } catch (err) {
      refreshMetrics('FAILED');
      recordDiagnostic('SUBSCRIPTION_FAILED', {
        detail: err instanceof Error ? err.message : 'Unable to create admin SFU session'
      });
      throw err;
    } finally {
      creatingSessionPromise = null;
    }
  };

  function enforceVideoCapacityBudget(protectedStudentIds: Set<string>, upcomingNeededCount: number) {
    const currentSlots = countActiveVideoSlots();
    if (currentSlots + upcomingNeededCount <= MAX_ACTIVE_VIDEO_SLOTS) return;

    // Collect oldest non-visible slots first so hidden search/filtered students don't blow browser decoders
    const evictCandidates: Array<{ slotKey: string; studentId: string; kind: SfuTrackKind; touchedAt: number; mid: string | undefined }> = [];
    for (const [slotKey, touchedAt] of slotLastTouchedAt.entries()) {
      const [sid, kind] = slotKey.split(':') as [string, SfuTrackKind];
      if (protectedStudentIds.has(sid)) continue;
      evictCandidates.push({
        slotKey,
        studentId: sid,
        kind,
        touchedAt,
        mid: slotMidMap.get(slotKey)
      });
    }
    evictCandidates.sort((a, b) => a.touchedAt - b.touchedAt);

    let projected = currentSlots + upcomingNeededCount;
    const midsToClose: string[] = [];
    for (const item of evictCandidates) {
      if (projected <= MAX_ACTIVE_VIDEO_SLOTS) break;
      clearSlotStreamAndSig(item.studentId, item.kind, 'IDLE');
      if (item.mid) midsToClose.push(item.mid);
      projected -= 1;
    }
    if (midsToClose.length > 0) {
      closeSpecificMidsOnSfu(midsToClose);
    }
  }

  function processMissingSubscriptions() {
    const vp = currentViewport;
    if (unmounted || !vp.enabled || !vp.sfuConfigured || !vp.examId) return;
    if (vp.subView !== 'grid' && vp.subView !== 'individual') return;

    const targetStudentIds = vp.subView === 'individual'
      ? (vp.selectedStudentId ? [vp.selectedStudentId] : [])
      : visibleIds;
    const protectedSet = new Set(targetStudentIds);

    const wantedMode = vp.subView === 'individual' ? vp.individualStreamMode : vp.gridStreamMode;
    const candidateKinds: SfuTrackKind[] = wantedMode === 'both'
      ? ['camera', 'screen']
      : wantedMode === 'screen'
        ? ['screen']
        : ['camera'];

    // 1. Reconcile active slots vs DB state and recover ended tracks
    const activeSlotSigs = new Map<string, string>();
    const midsToClose: string[] = [];

    for (const sid of targetStudentIds) {
      const st = rosterById.get(sid);
      if (!st) continue;
      const tracksMap = st.publishedTracks || {};
      for (const kind of ['camera', 'screen'] as const) {
        const slotKey = `${sid}:${kind}`;
        const pub = tracksMap[kind];
        const nextSig = pub?.trackName ? `${pub.trackName}:${pub.publishedAt || '1'}` : null;
        const prevSig = subscribedSigBySlot.get(slotKey);
        if (nextSig) {
          activeSlotSigs.set(slotKey, nextSig);
          if (prevSig && prevSig !== nextSig && !inFlightSlots.has(slotKey)) {
            const deadMid = detachSlotTracking(slotKey);
            if (deadMid) midsToClose.push(deadMid);
          }
        } else if (prevSig && !inFlightSlots.has(slotKey)) {
          const deadMid = slotMidMap.get(slotKey);
          if (deadMid) midsToClose.push(deadMid);
          clearSlotStreamAndSig(sid, kind, 'OFFLINE');
        }
      }
    }

    // Also close tracks for students whose local WebRTC track died while DB still shows active
    for (const [slotKey] of activeSlotSigs.entries()) {
      if (inFlightSlots.has(slotKey)) continue;
      const [sid, kind] = slotKey.split(':') as [string, SfuTrackKind];
      const m = mediaById.get(sid);
      const stream = kind === 'camera' ? m?.cameraStream : m?.screenStream;
      const track = stream?.getVideoTracks?.()[0];
      if (stream && track && track.readyState === 'ended') {
        const deadMid = slotMidMap.get(slotKey);
        if (deadMid) midsToClose.push(deadMid);
        clearSlotStreamAndSig(sid, kind, 'RECOVERING');
        recordDiagnostic('TRACK_ENDED', { studentId: sid, detail: `${kind} ended unexpectedly; scheduling self-heal` });
      }
    }

    if (midsToClose.length > 0) {
      closeSpecificMidsOnSfu(midsToClose);
    }

    // 2. Build missing slot subscriptions (skipping slots already subscribed OR in flight OR backing off)
    const slotsToSubscribe: Array<{ studentId: string; kind: SfuTrackKind; slotKey: string; sig: string }> = [];
    for (const sid of targetStudentIds) {
      const retryInfo = retryByStudent.get(sid);
      if (retryInfo?.timer) continue; // Waiting on per-student exponential backoff timer

      const currentCount = countActiveVideoSlots() + slotsToSubscribe.length;
      if (currentCount >= MAX_ACTIVE_VIDEO_SLOTS) {
        // Attempt LRU eviction of hidden slots first; stop cleanly if visible viewport itself exceeds hard cap
        enforceVideoCapacityBudget(protectedSet, 1);
        if (countActiveVideoSlots() + slotsToSubscribe.length >= MAX_ACTIVE_VIDEO_SLOTS) {
          refreshMetrics();
          break;
        }
      }

      for (const kind of candidateKinds) {
        const slotKey = `${sid}:${kind}`;
        const sig = activeSlotSigs.get(slotKey);
        if (!sig) continue;
        if (subscribedSigBySlot.get(slotKey) === sig) {
          // Update touch recency cleanly without network work
          slotLastTouchedAt.set(slotKey, Date.now());
          continue;
        }
        if (inFlightSlots.has(slotKey)) {
          recordDiagnostic('DUPLICATE_SUBSCRIPTION_PREVENTED', {
            studentId: sid,
            publicationId: sig,
            detail: `Skipped duplicate pull while ${slotKey} is in-flight`
          });
          continue;
        }
        slotsToSubscribe.push({ studentId: sid, kind, slotKey, sig });
      }
    }

    if (slotsToSubscribe.length === 0) return;

    const needAudit =
      vp.subView === 'individual' &&
      Boolean(vp.selectedStudentId) &&
      lastAuditedIndividualKey !== `${vp.examId}:${vp.selectedStudentId}`;
    if (needAudit && vp.selectedStudentId) {
      lastAuditedIndividualKey = `${vp.examId}:${vp.selectedStudentId}`;
    }

    slotsToSubscribe.forEach(({ slotKey, studentId, kind }) => {
      inFlightSlots.add(slotKey);
      updateStudentMedia(studentId, (prev) => ({
        ...(kind === 'camera'
          ? { cameraState: prev.cameraStream ? prev.cameraState : 'CONNECTING' }
          : { screenState: prev.screenStream ? prev.screenState : 'CONNECTING' })
      }));
    });

    const examIdSnapshot = vp.examId;
    const isIndividual = vp.subView === 'individual';

    void sdpQueue(async () => {
      try {
        if (unmounted) return;
        const sidSession = await ensureAdminSfuConnection(examIdSnapshot);
        const pc = adminPc;
        if (!pc || pc.signalingState === 'closed' || unmounted) return;

        // Re-verify right inside the serial queue so rapid state transitions never trigger duplicate pulls
        const activeSubsMap = new Map<string, SfuTrackKind[]>();
        const activeSlotsRun: typeof slotsToSubscribe = [];
        for (const item of slotsToSubscribe) {
          if (subscribedSigBySlot.get(item.slotKey) === item.sig) {
            recordDiagnostic('DUPLICATE_SUBSCRIPTION_PREVENTED', {
              studentId: item.studentId,
              publicationId: item.sig,
              detail: `Deduplicated inside serial queue (${item.slotKey})`
            });
            continue;
          }
          const arr = activeSubsMap.get(item.studentId) || [];
          if (!arr.includes(item.kind)) arr.push(item.kind);
          activeSubsMap.set(item.studentId, arr);
          activeSlotsRun.push(item);
        }

        const subscriptions = Array.from(activeSubsMap.entries()).map(([studentId, kinds]) => ({
          studentId,
          kinds
        }));
        if (subscriptions.length === 0) return;

        const subRes = await subscribeAdminSfuTracks({
          adminSessionId: sidSession,
          examId: examIdSnapshot,
          subscriptions,
          auditIndividual: isIndividual && needAudit
        });

        const returnedTracks: ResolvedSfuTrackMeta[] = Array.isArray(subRes?.resolvedTracks)
          ? subRes.resolvedTracks
          : Array.isArray(subRes?.tracks)
            ? subRes.tracks
            : [];

        // IMPORTANT: Map mid -> track metadata BEFORE setRemoteDescription (ontrack fires synchronously)
        for (const t of returnedTracks) {
          if (!t?.errorCode && t?.mid !== undefined && t?.mid !== null && t.studentId && t.kind) {
            midMetaMap.set(String(t.mid), t);
          }
        }

        if (subRes?.sessionDescription?.sdp) {
          await completeAdminSfuAnswer({
            pc,
            sessionDescription: subRes.sessionDescription,
            requiresImmediateRenegotiation: Boolean(subRes.requiresImmediateRenegotiation),
            renegotiateFn: (desc) =>
              renegotiateAdminSfuSession({
                adminSessionId: sidSession,
                sessionDescription: desc
              })
          });
        }

        const transceivers = pc.getTransceivers();
        for (const t of returnedTracks) {
          if (t?.mid === undefined || t?.mid === null || !t.studentId || !t.kind) continue;
          const sid = t.studentId;
          const kind = t.kind as SfuTrackKind;
          if (kind !== 'camera' && kind !== 'screen') continue;
          const slotKey = `${sid}:${kind}`;
          if (t.errorCode) {
            recordDiagnostic('SUBSCRIPTION_FAILED', {
              studentId: sid,
              publicationId: t.trackName,
              detail: `${t.errorCode}: ${t.errorDescription || 'track error'}`
            });
            scheduleStudentRecovery(sid, `${kind}_${t.errorCode}`);
            continue;
          }

          const tr = transceivers.find((item) => String(item.mid) === String(t.mid));
          const mediaTrack = tr?.receiver?.track;
          const existingMedia = mediaById.get(sid);
          const prevStream = kind === 'camera' ? existingMedia?.cameraStream : existingMedia?.screenStream;
          const prevTrack = prevStream?.getVideoTracks?.()[0];
          if (mediaTrack && (!prevStream || !prevTrack || prevTrack.id !== mediaTrack.id || prevTrack.readyState === 'ended')) {
            const newStream = new MediaStream([mediaTrack]);
            slotLastTouchedAt.set(slotKey, Date.now());
            slotMidMap.set(slotKey, String(t.mid));
            clearStudentRetry(sid);
            updateStudentMedia(sid, (prev) => ({
              ...(kind === 'camera'
                ? { cameraStream: newStream, cameraState: 'CONNECTED' as const, cameraMid: String(t.mid) }
                : { screenStream: newStream, screenState: 'CONNECTED' as const, screenMid: String(t.mid) }),
              retryCount: 0,
              nextRetryAt: null,
              lastError: null,
              lastSubscribedAt: Date.now()
            }));
          }
          const matchedSlot = activeSlotsRun.find((s) => s.slotKey === slotKey);
          if (matchedSlot) {
            const hadRetries = (retryByStudent.get(sid)?.attempt || 0) > 0;
            subscribedSigBySlot.set(slotKey, matchedSlot.sig);
            if (hadRetries) {
              recordDiagnostic('RECONNECT_SUCCESSFUL', {
                studentId: sid,
                publicationId: matchedSlot.sig,
                detail: `${kind} recovered on mid=${t.mid}`
              });
            }
          }
        }

        // Isolate per-student failures returned cleanly from backend
        if (Array.isArray(subRes?.failedStudents)) {
          for (const failed of subRes.failedStudents) {
            if (!failed?.studentId) continue;
            recordDiagnostic('SUBSCRIPTION_FAILED', {
              studentId: String(failed.studentId),
              detail: String(failed.message || failed.code || 'track pull failed')
            });
            scheduleStudentRecovery(String(failed.studentId), String(failed.code || 'track_unavailable'));
          }
        }
      } catch (err: unknown) {
        const status = (err as { status?: number })?.status;
        const code = (err as { code?: string })?.code;
        const msg = err instanceof Error ? err.message.toLowerCase() : '';
        const isAdminSessionDead =
          status === 404 ||
          status === 410 ||
          code === 'session_not_found' ||
          msg.includes('authorized admin monitoring session not found') ||
          msg.includes('renegotiate');
        if (isAdminSessionDead) {
          scheduleAdminSessionRebuild(`http_${status || 'err'}`);
        } else {
          // Recover affected students individually without dropping healthy peers
          const uniqueAffected = Array.from(new Set(slotsToSubscribe.map((s) => s.studentId)));
          for (const sid of uniqueAffected) {
            scheduleStudentRecovery(sid, msg || `status_${status || 500}`);
          }
        }
      } finally {
        slotsToSubscribe.forEach(({ slotKey }) => inFlightSlots.delete(slotKey));
      }
    });
  }

  async function runMediaHealthCheck() {
    if (unmounted || !adminPc || adminPc.signalingState === 'closed' || !adminSessionId) return;
    const pc = adminPc;
    try {
      const stats = await pc.getStats();
      const midStatsNow = new Map<string, { frames: number; bytes: number }>();
      stats.forEach((rep) => {
        if (rep.type === 'inbound-rtp' && rep.kind === 'video') {
          const tr = pc.getTransceivers().find((t) => t.receiver?.track?.id && rep.trackIdentifier === t.receiver.track.id);
          const mid = rep.mid ? String(rep.mid) : tr?.mid ? String(tr.mid) : null;
          if (mid) {
            midStatsNow.set(mid, {
              frames: Number(rep.framesDecoded || 0),
              bytes: Number(rep.bytesReceived || 0)
            });
          }
        }
      });

      const midsToReheal: Array<{ studentId: string; kind: SfuTrackKind; mid: string; reason: string }> = [];
      for (const [slotKey, sig] of subscribedSigBySlot.entries()) {
        if (inFlightSlots.has(slotKey)) continue;
        const [sid, kind] = slotKey.split(':') as [string, SfuTrackKind];
        const st = rosterById.get(sid);
        if (!st || st.connectionStatus !== 'CONNECTED') continue;
        const pub = st.publishedTracks?.[kind];
        if (!pub?.trackName) continue;
        const mid = slotMidMap.get(slotKey);
        const media = mediaById.get(sid);
        const stream = kind === 'camera' ? media?.cameraStream : media?.screenStream;
        const track = stream?.getVideoTracks?.()[0];
        if (!track || track.readyState === 'ended') {
          if (mid) midsToReheal.push({ studentId: sid, kind, mid, reason: 'track_ended' });
          continue;
        }
        if (mid && midStatsNow.has(mid)) {
          const cur = midStatsNow.get(mid)!;
          const prev = inboundStatsByMid.get(mid);
          const progressed = !prev || cur.frames > prev.frames || cur.bytes > prev.bytes;
          const nextStagnant = progressed ? 0 : prev.stagnantTicks + 1;
          inboundStatsByMid.set(mid, { frames: cur.frames, bytes: cur.bytes, stagnantTicks: nextStagnant });
          // Wait until >= 3 checks (18s of 0 new bytes/frames) before declaring stale to avoid flagging stationary screens!
          if (nextStagnant >= 3 && track.muted) {
            midsToReheal.push({ studentId: sid, kind, mid, reason: `stalled_muted_${nextStagnant}x` });
          }
        }
        void sig;
      }

      if (midsToReheal.length > 0) {
        const closeList: string[] = [];
        for (const item of midsToReheal) {
          recordDiagnostic('STALE_PUBLICATION_DETECTED', {
            studentId: item.studentId,
            publicationId: item.mid,
            detail: `${item.kind} detected stale (${item.reason}); self-healing`
          });
          clearSlotStreamAndSig(item.studentId, item.kind, 'RECOVERING');
          closeList.push(item.mid);
        }
        closeSpecificMidsOnSfu(closeList);
        if (currentViewport.examId) {
          await discoverAdminSfuTracks({ examId: currentViewport.examId, verifySfu: true }).catch(() => {});
        }
        processMissingSubscriptions();
      }
    } catch {
      // Non-blocking health telemetry
    }
  }

  const ensureBackgroundLoops = () => {
    if (!healthLoopTimer) {
      healthLoopTimer = setInterval(() => {
        void runMediaHealthCheck();
      }, 6000);
    }
    if (!visibilityBound && typeof document !== 'undefined') {
      visibilityBound = true;
      document.addEventListener('visibilitychange', handleVisibilityWakeup);
    }
  };

  function handleVisibilityWakeup() {
    if (typeof document !== 'undefined' && document.hidden) return;
    if (!unmounted && currentViewport.enabled && currentViewport.sfuConfigured) {
      void runMediaHealthCheck();
      processMissingSubscriptions();
    }
  }

  // --- Public Store API Implementation ---
  const applyRosterSnapshot: InvigilationStoreApi['applyRosterSnapshot'] = (incoming, syncSeq, options = {}) => {
    const incomingIds: string[] = [];
    const incomingSet = new Set<string>();
    const changedStudentIds: string[] = [];
    const prevVisibleSet = new Set(visibleIds);

    if (syncSeq > lastSyncSeq) {
      lastSyncSeq = syncSeq;
    }

    for (const next of incoming) {
      const sid = next.candidateId;
      incomingIds.push(sid);
      incomingSet.add(sid);

      const prev = rosterById.get(sid);
      const lastStudentSeq = seqByStudent.get(sid) || 0;
      const merged: RosterStudent =
        prev && lastStudentSeq > syncSeq
          ? {
              ...next,
              connectionStatus: prev.connectionStatus,
              cameraStatus: prev.cameraStatus,
              microphoneStatus: prev.microphoneStatus,
              screenShareStatus: prev.screenShareStatus,
              connectionQuality: prev.connectionQuality,
              publishedTracks: prev.publishedTracks
            }
          : next;

      if (!prev || !shallowEqualStudent(prev, merged)) {
        rosterById.set(sid, merged);
        if (syncSeq > lastStudentSeq) seqByStudent.set(sid, syncSeq);
        changedStudentIds.push(sid);
        if (!prev) {
          recordDiagnostic('STUDENT_JOINED', {
            studentId: sid,
            connectionState: merged.connectionStatus,
            detail: `${merged.fullName} (${merged.registrationId})`
          });
        }
      }
    }

    const allowRemoveMissing = options.allowRemoveMissing !== false;
    const resetOrder = options.resetOrder === true;
    let nextVisibleIds: string[];
    if (resetOrder) {
      nextVisibleIds = incomingIds;
    } else if (allowRemoveMissing) {
      // Preserve relative DOM order of already-mounted cards so existing <video> elements never move/pause via insertBefore
      const preserved = visibleIds.filter((id) => incomingSet.has(id));
      const added = incomingIds.filter((id) => !prevVisibleSet.has(id));
      nextVisibleIds = [...preserved, ...added];
    } else {
      nextVisibleIds = Array.from(new Set([...visibleIds, ...incomingIds.filter((id) => !prevVisibleSet.has(id))]));
    }

    const idsChanged =
      nextVisibleIds.length !== visibleIds.length ||
      nextVisibleIds.some((id, idx) => visibleIds[idx] !== id);

    if (idsChanged) {
      visibleIds = nextVisibleIds;
      notifySet(visibleIdsListeners);
    }

    for (const sid of changedStudentIds) {
      notifySet(studentListeners.get(sid));
    }

    refreshMetrics();
    processMissingSubscriptions();
  };

  const applySocketEvent: InvigilationStoreApi['applySocketEvent'] = (kind, payload, hooks = {}) => {
    const data = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const sid = data.candidateId ? String(data.candidateId) : data.studentId ? String(data.studentId) : '';
    const eventSeq = typeof data.syncSeq === 'number' ? data.syncSeq : 0;
    if (eventSeq > lastSyncSeq) {
      lastSyncSeq = eventSeq;
    }

    // Deduplicate stale/out-of-order student events safely
    if (sid && eventSeq > 0) {
      const prevSeq = seqByStudent.get(sid) || 0;
      if (eventSeq < prevSeq) {
        return;
      }
      seqByStudent.set(sid, eventSeq);
    }

    if (kind === 'invigilation:connection-quality-updated' && sid) {
      const q = String(data.connectionQuality || 'UNKNOWN');
      updateQuality(sid, q);
      const prev = rosterById.get(sid);
      if (prev && prev.connectionQuality !== q) {
        rosterById.set(sid, { ...prev, connectionQuality: q });
        notifySet(studentListeners.get(sid));
      }
      return;
    }

    if (kind === 'invigilation:student-joined' && sid) {
      const prev = rosterById.get(sid);
      const incomingTracks = (data.publishedTracks && typeof data.publishedTracks === 'object'
        ? data.publishedTracks
        : prev?.publishedTracks || {}) as RosterStudent['publishedTracks'];

      const nextStudent: RosterStudent = prev
        ? {
            ...prev,
            connectionStatus: String(data.connectionStatus || 'CONNECTED'),
            cameraStatus: String(data.cameraStatus || prev.cameraStatus || 'ACTIVE'),
            microphoneStatus: String(data.microphoneStatus || prev.microphoneStatus || 'UNKNOWN'),
            screenShareStatus: String(data.screenShareStatus || prev.screenShareStatus || 'INACTIVE'),
            connectionQuality: String(data.connectionQuality || prev.connectionQuality || 'UNKNOWN'),
            publishedTracks: incomingTracks,
            lastHeartbeatAt: String(data.lastHeartbeatAt || data.timestamp || new Date().toISOString())
          }
        : {
            candidateId: sid,
            registrationId: String(data.registrationId || 'Pending'),
            fullName: String(data.fullName || 'Live Candidate'),
            studentClass: String(data.studentClass || '—'),
            hallTicketNumber: data.hallTicketNumber ? String(data.hallTicketNumber) : null,
            examId: String(data.examId || currentViewport.examId || ''),
            examSessionId: data.examSessionId ? String(data.examSessionId) : null,
            examStatus: String(data.examStatus || 'IN_PROGRESS'),
            presenceStage: 'IN_EXAM',
            warningCount: 0,
            pendingAlerts: 0,
            slotKey: String(data.slotKey || 'DEFAULT'),
            slotLabel: String(data.slotLabel || 'Default Slot'),
            liveSessionId: data.liveSessionId ? String(data.liveSessionId) : null,
            roomName: null,
            livekitIdentity: `student:${sid}`,
            sfuProvider: 'cloudflare-realtime',
            sfuConnected: true,
            publishedTracks: incomingTracks,
            connectionStatus: String(data.connectionStatus || 'CONNECTED'),
            cameraStatus: String(data.cameraStatus || 'ACTIVE'),
            microphoneStatus: String(data.microphoneStatus || 'UNKNOWN'),
            screenShareStatus: String(data.screenShareStatus || 'INACTIVE'),
            connectionQuality: String(data.connectionQuality || 'UNKNOWN'),
            monitoringPlatform: String(data.monitoringPlatform || 'DESKTOP_WEB'),
            micPermissionStatus: 'GRANTED',
            lastHeartbeatAt: String(data.lastHeartbeatAt || data.timestamp || new Date().toISOString()),
            activeCall: null
          };

      rosterById.set(sid, nextStudent);
      if (!prev || !visibleIds.includes(sid)) {
        // Append newly joined student ID so already-streaming cards keep their exact DOM indices
        visibleIds = [...visibleIds.filter((id) => id !== sid), sid];
        notifySet(visibleIdsListeners);
        recordDiagnostic('STUDENT_JOINED', {
          studentId: sid,
          connectionState: nextStudent.connectionStatus,
          detail: `${nextStudent.fullName} joined live grid incrementally`
        });
      }
      notifySet(studentListeners.get(sid));
      refreshMetrics();
      processMissingSubscriptions();
      return;
    }

    if (kind === 'invigilation:student-left' && sid) {
      const prev = rosterById.get(sid);
      if (prev) {
        rosterById.set(sid, {
          ...prev,
          connectionStatus: 'DISCONNECTED',
          publishedTracks: {},
          lastHeartbeatAt: String(data.endedAt || data.timestamp || prev.lastHeartbeatAt)
        });
        notifySet(studentListeners.get(sid));
      }
      clearStudentRetry(sid);
      const mids: string[] = [];
      for (const k of ['camera', 'screen'] as const) {
        const mid = slotMidMap.get(`${sid}:${k}`);
        if (mid) mids.push(mid);
        clearSlotStreamAndSig(sid, k, 'OFFLINE');
      }
      if (mids.length > 0) closeSpecificMidsOnSfu(mids);
      recordDiagnostic('STUDENT_DISCONNECTED', { studentId: sid, detail: 'Student left monitoring session' });
      return;
    }

    if (
      (kind === 'invigilation:camera-updated' ||
        kind === 'invigilation:screen-share-started' ||
        kind === 'invigilation:screen-share-stopped' ||
        kind === 'invigilation:media-reconnected' ||
        kind === 'invigilation:student-status-updated' ||
        kind === 'stream') &&
      sid
    ) {
      const prev = rosterById.get(sid);
      if (!prev) {
        // Unknown student (e.g. page joined mid-exam before first snapshot completed): refresh roster safely
        hooks.onRefreshNeeded?.();
        return;
      }
      const nextTracks =
        data.publishedTracks && typeof data.publishedTracks === 'object'
          ? (data.publishedTracks as RosterStudent['publishedTracks'])
          : data.tracks && typeof data.tracks === 'object'
            ? (data.tracks as RosterStudent['publishedTracks'])
            : prev.publishedTracks;
      const updated: RosterStudent = {
        ...prev,
        ...(data.connectionStatus ? { connectionStatus: String(data.connectionStatus) } : {}),
        ...(data.cameraStatus ? { cameraStatus: String(data.cameraStatus) } : {}),
        ...(data.microphoneStatus ? { microphoneStatus: String(data.microphoneStatus) } : {}),
        ...(data.screenShareStatus ? { screenShareStatus: String(data.screenShareStatus) } : {}),
        ...(data.connectionQuality ? { connectionQuality: String(data.connectionQuality) } : {}),
        ...(typeof data.interruptions === 'number' ? { screenShareInterruptions: data.interruptions } : {}),
        ...(data.lastHeartbeatAt ? { lastHeartbeatAt: String(data.lastHeartbeatAt) } : {}),
        publishedTracks: nextTracks
      };
      rosterById.set(sid, updated);
      notifySet(studentListeners.get(sid));

      if (kind === 'invigilation:camera-updated' && data.cameraStatus === 'DISABLED') {
        const deadMid = slotMidMap.get(`${sid}:camera`);
        clearSlotStreamAndSig(sid, 'camera', 'OFFLINE');
        if (deadMid) closeSpecificMidsOnSfu([deadMid]);
      }
      if (kind === 'invigilation:screen-share-stopped' || (kind === 'stream' && data.screenShareStatus === 'STOPPED')) {
        const deadMid = slotMidMap.get(`${sid}:screen`);
        clearSlotStreamAndSig(sid, 'screen', 'OFFLINE');
        if (deadMid) closeSpecificMidsOnSfu([deadMid]);
      }
      if (kind === 'invigilation:media-reconnected') {
        clearStudentRetry(sid);
        recordDiagnostic('RECONNECT_STARTED', {
          studentId: sid,
          detail: 'Student reported media reconnect; syncing latest tracks'
        });
      }
      processMissingSubscriptions();
      return;
    }

    if (kind === 'sfu_track_update' && sid) {
      if (data.connectionStatus === 'DISCONNECTED') {
        clearStudentRetry(sid);
        const mids: string[] = [];
        for (const k of ['camera', 'screen'] as const) {
          const mid = slotMidMap.get(`${sid}:${k}`);
          if (mid) mids.push(mid);
          clearSlotStreamAndSig(sid, k, 'OFFLINE');
        }
        if (mids.length > 0) closeSpecificMidsOnSfu(mids);
        recordDiagnostic('STUDENT_DISCONNECTED', { studentId: sid, detail: 'SFU track update: DISCONNECTED' });
        hooks.onRefreshNeeded?.();
        return;
      }

      const closedKinds = Array.isArray(data.closedKinds) ? data.closedKinds.map(String) : [];
      const publishedKinds = Array.isArray(data.publishedKinds) ? data.publishedKinds.map(String) : [];
      const incomingTracks = (data.tracks && typeof data.tracks === 'object'
        ? data.tracks
        : null) as RosterStudent['publishedTracks'] | null;

      if (closedKinds.length > 0) {
        const mids: string[] = [];
        for (const k of closedKinds) {
          if (k !== 'camera' && k !== 'screen') continue;
          const mid = slotMidMap.get(`${sid}:${k}`);
          if (mid) mids.push(mid);
          clearSlotStreamAndSig(sid, k, 'OFFLINE');
        }
        if (mids.length > 0) closeSpecificMidsOnSfu(mids);
      }

      const prev = rosterById.get(sid);
      if (prev && incomingTracks) {
        rosterById.set(sid, { ...prev, publishedTracks: incomingTracks });
        notifySet(studentListeners.get(sid));
      } else if (!prev) {
        hooks.onRefreshNeeded?.();
      }

      if (publishedKinds.length > 0 && !data.isAudioCall) {
        let needsPull = false;
        const replacedMids: string[] = [];
        for (const k of publishedKinds) {
          if (k !== 'camera' && k !== 'screen') continue;
          const slotKey = `${sid}:${k}`;
          const pub = incomingTracks?.[k];
          const incomingSig = pub?.trackName ? `${pub.trackName}:${pub.publishedAt || '1'}` : null;
          const currentSig = subscribedSigBySlot.get(slotKey);
          if (!currentSig || (incomingSig && currentSig !== incomingSig)) {
            if (currentSig && incomingSig && currentSig !== incomingSig) {
              const deadMid = detachSlotTracking(slotKey);
              if (deadMid) replacedMids.push(deadMid);
            } else {
              subscribedSigBySlot.delete(slotKey);
            }
            needsPull = true;
          }
        }
        if (replacedMids.length > 0) {
          closeSpecificMidsOnSfu(replacedMids);
        }
        if (needsPull) {
          processMissingSubscriptions();
        }
      }
      return;
    }

    if (kind === 'alert' || kind === 'action' || kind === 'multiple_session') {
      hooks.onRefreshNeeded?.();
    }
  };

  const syncViewportSubscriptions = (params: SyncViewportParams) => {
    currentViewport = params;
    ensureBackgroundLoops();
    if (params.subView !== 'grid' && params.subView !== 'individual') {
      lastAuditedIndividualKey = '';
      // Keep active subscriptions alive while switching tabs (Part 5: avoid unnecessary destruction on tab switches)
      return;
    }
    processMissingSubscriptions();
  };

  const retryStudentMedia = (candidateId: string) => {
    clearStudentRetry(candidateId);
    subscribedSigBySlot.delete(`${candidateId}:camera`);
    subscribedSigBySlot.delete(`${candidateId}:screen`);
    const mids = [
      slotMidMap.get(`${candidateId}:camera`),
      slotMidMap.get(`${candidateId}:screen`)
    ].filter((m): m is string => Boolean(m));
    if (mids.length > 0) closeSpecificMidsOnSfu(mids);
    clearSlotStreamAndSig(candidateId, 'camera', 'CONNECTING');
    clearSlotStreamAndSig(candidateId, 'screen', 'CONNECTING');
    recordDiagnostic('RECONNECT_STARTED', {
      studentId: candidateId,
      detail: 'Manual invigilator retry triggered'
    });
    processMissingSubscriptions();
  };

  const reconcileAfterSocketReconnect = async (examId: string) => {
    if (unmounted || !examId) return;
    await discoverAdminSfuTracks({ examId, verifySfu: true }).catch(() => {});
    processMissingSubscriptions();
  };

  const dispose = () => {
    unmounted = true;
    if (healthLoopTimer) {
      clearInterval(healthLoopTimer);
      healthLoopTimer = null;
    }
    if (visibilityBound && typeof document !== 'undefined') {
      visibilityBound = false;
      document.removeEventListener('visibilitychange', handleVisibilityWakeup);
    }
    const sid = adminSessionId;
    if (sid) {
      try {
        const token = localStorage.getItem('adminToken');
        const apiBase = getActiveApiBaseUrl();
        fetch(`${apiBase}/api/live-invigilation/sfu/admin/disconnect`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {})
          },
          body: JSON.stringify({ adminSessionId: sid }),
          keepalive: true
        }).catch(() => {});
      } catch {
        // Ignore
      }
    }
    void resetAllMedia(false);
  };

  return {
    subscribeVisibleIds: (listener) => {
      visibleIdsListeners.add(listener);
      return () => visibleIdsListeners.delete(listener);
    },
    getVisibleIds: () => visibleIds,

    subscribeStudent: (candidateId, listener) => {
      let set = studentListeners.get(candidateId);
      if (!set) {
        set = new Set();
        studentListeners.set(candidateId, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set?.size === 0) studentListeners.delete(candidateId);
      };
    },
    getStudent: (candidateId) => rosterById.get(candidateId),

    subscribeMedia: (candidateId, listener) => {
      let set = mediaListeners.get(candidateId);
      if (!set) {
        set = new Set();
        mediaListeners.set(candidateId, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set?.size === 0) mediaListeners.delete(candidateId);
      };
    },
    getMedia: (candidateId) => {
      const existing = mediaById.get(candidateId);
      if (existing) return existing;
      let def = defaultMediaCache.get(candidateId);
      if (!def) {
        def = createInitialMediaState(candidateId);
        defaultMediaCache.set(candidateId, def);
      }
      return def;
    },

    subscribeQuality: (candidateId, listener) => {
      let set = qualityListeners.get(candidateId);
      if (!set) {
        set = new Set();
        qualityListeners.set(candidateId, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set?.size === 0) qualityListeners.delete(candidateId);
      };
    },
    getQuality: (candidateId) => qualityById.get(candidateId) || 'UNKNOWN',

    subscribeMetrics: (listener) => {
      metricsListeners.add(listener);
      return () => metricsListeners.delete(listener);
    },
    getMetrics: () => metrics,

    subscribeDiagnostics: (listener) => {
      diagnosticsListeners.add(listener);
      return () => diagnosticsListeners.delete(listener);
    },
    getDiagnostics: () => diagnostics,

    setIceServers: (servers) => {
      if (Array.isArray(servers) && servers.length > 0) {
        adminIceServers = servers;
      }
    },
    applyRosterSnapshot,
    applySocketEvent,
    syncViewportSubscriptions,
    retryStudentMedia,
    resetAllMedia,
    reconcileAfterSocketReconnect,
    dispose
  };
}

const InvigilationStoreContext = createContext<InvigilationStoreApi | null>(null);

export function InvigilationStoreProvider({ children }: { children: React.ReactNode }) {
  const [store] = React.useState<InvigilationStoreApi>(() => createInvigilationStore());

  useEffect(() => {
    const onBeforeUnload = () => {
      store.dispose();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      store.dispose();
    };
  }, [store]);

  return (
    <InvigilationStoreContext.Provider value={store}>
      {children}
    </InvigilationStoreContext.Provider>
  );
}

export function useInvigilationStore(): InvigilationStoreApi {
  const store = useContext(InvigilationStoreContext);
  if (!store) {
    throw new Error('useInvigilationStore must be used inside InvigilationStoreProvider');
  }
  return store;
}

export function useVisibleStudentIds(): string[] {
  const store = useInvigilationStore();
  return useSyncExternalStore(store.subscribeVisibleIds, store.getVisibleIds);
}

export function useRosterStudent(candidateId: string): RosterStudent | undefined {
  const store = useInvigilationStore();
  const subscribe = React.useCallback(
    (cb: () => void) => store.subscribeStudent(candidateId, cb),
    [store, candidateId]
  );
  const getSnapshot = React.useCallback(
    () => store.getStudent(candidateId),
    [store, candidateId]
  );
  return useSyncExternalStore(subscribe, getSnapshot);
}

export function useStudentMedia(candidateId: string): PerStudentMediaState {
  const store = useInvigilationStore();
  const subscribe = React.useCallback(
    (cb: () => void) => store.subscribeMedia(candidateId, cb),
    [store, candidateId]
  );
  const getSnapshot = React.useCallback(
    () => store.getMedia(candidateId),
    [store, candidateId]
  );
  return useSyncExternalStore(subscribe, getSnapshot);
}

export function useStudentLiveQuality(candidateId: string): string {
  const store = useInvigilationStore();
  const subscribe = React.useCallback(
    (cb: () => void) => store.subscribeQuality(candidateId, cb),
    [store, candidateId]
  );
  const getSnapshot = React.useCallback(
    () => store.getQuality(candidateId),
    [store, candidateId]
  );
  return useSyncExternalStore(subscribe, getSnapshot);
}

export function useInvigilationMediaMetrics(): MediaStoreMetrics {
  const store = useInvigilationStore();
  return useSyncExternalStore(store.subscribeMetrics, store.getMetrics);
}

export function useSfuDiagnostics(): SfuDiagnosticEntry[] {
  const store = useInvigilationStore();
  return useSyncExternalStore(store.subscribeDiagnostics, store.getDiagnostics);
}
