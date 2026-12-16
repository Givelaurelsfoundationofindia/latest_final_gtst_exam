import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useRef,
  useCallback
} from 'react';
import { useLocation } from 'react-router-dom';
import { AuthContext } from './AuthContext';
import { SystemCheckContext } from './SystemCheckContext';
import { ExamContext } from './ExamContext';
import {
  fetchLiveInvigilationConfig,
  createStudentSfuSession,
  publishStudentSfuTracks,
  renegotiateStudentSfuSession,
  closeStudentSfuTracks,
  subscribeStudentAudioCallTrack,
  joinLiveInvigilationSession,
  updateLiveInvigilationStatus,
  leaveLiveInvigilationSession,
  reportScreenShareEvent,
  fetchStudentInvigilationInbox,
  replyToInvigilationMessage,
  acceptInvigilationAudioCall,
  declineInvigilationAudioCall,
  endInvigilationAudioCall
} from '../services/liveInvigilationService';
import {
  getScreenShareCapability,
  normalizeScreenShareError
} from '../utils/screenShareSupport';
import {
  requestAndroidScreenCapture,
  stopAndroidScreenCapture,
  subscribeAndroidProjectionEvents
} from '../utils/androidProctoringBridge';
import { resolveSfuProvider, SFU_PROVIDERS } from '../utils/sfuTransportAdapter';
import {
  createCloudflarePeerConnection,
  createSerialQueue,
  publishTracksOverSfu,
  completeRemoteSubscriptionSfu,
  measurePeerConnectionQuality
} from '../utils/cloudflareWebRtc';
import LiveInvigilationOverlay from '../components/invigilation/LiveInvigilationOverlay';

const PRIVACY_STORAGE_KEY = 'gtst_live_invigilation_privacy_v1';
const STUDENT_RETRY_BASE_MS = 1200;
const STUDENT_RETRY_MAX_MS = 30000;
const STUDENT_RETRY_MAX_ATTEMPTS = 8;

function computeBackoffWithJitter(attempt) {
  const exp = Math.min(STUDENT_RETRY_MAX_MS, STUDENT_RETRY_BASE_MS * Math.pow(2, Math.max(0, attempt)));
  const jitter = 0.8 + Math.random() * 0.4; // +/-20% jitter to avoid thundering herd
  return Math.min(STUDENT_RETRY_MAX_MS, Math.round(exp * jitter));
}

export const LiveInvigilationContext = createContext({
  enabled: false,
  configLoaded: false,
  sfuProvider: SFU_PROVIDERS.CLOUDFLARE_REALTIME,
  connectionStatus: 'DISCONNECTED',
  cameraStatus: 'UNKNOWN',
  microphoneStatus: 'UNKNOWN',
  monitoringPlatform: 'DESKTOP_WEB',
  browserCapabilities: {},
  screenShareSupported: true,
  screenSharePreGranted: false
});

export function LiveInvigilationProvider({ children }) {
  const { token, isAuthenticated } = useContext(AuthContext) || {};
  const { camera, microphone } = useContext(SystemCheckContext) || {};
  const { sessionId, submitted, examComplete, waitingForStart } = useContext(ExamContext) || {};
  const location = useLocation();

  const [enabled, setEnabled] = useState(false);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [configured, setConfigured] = useState(false);
  const [sfuProvider, setSfuProvider] = useState(SFU_PROVIDERS.CLOUDFLARE_REALTIME);
  const [iceServers, setIceServers] = useState([]);
  const [privacyNotice, setPrivacyNotice] = useState(null);
  const [privacyAccepted, setPrivacyAccepted] = useState(() => {
    try {
      return sessionStorage.getItem(PRIVACY_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  });

  const [connectionStatus, setConnectionStatus] = useState('DISCONNECTED');
  const [cameraStatus, setCameraStatus] = useState('UNKNOWN');
  const [liveSessionId, setLiveSessionId] = useState(null);

  const initialScreenCapability = getScreenShareCapability();
  const [screenShareCapability, setScreenShareCapability] = useState(initialScreenCapability);
  const [screenSharePreGranted, setScreenSharePreGranted] = useState(false);

  const microphoneStatus = !microphone
    ? 'UNKNOWN'
    : microphone.error
      ? (microphone.error.toLowerCase().includes('denied') || microphone.error.toLowerCase().includes('permission') ? 'DENIED' : 'UNAVAILABLE')
      : microphone.ready
        ? (microphone.activity === 'no-signal' ? 'NO_SIGNAL' : microphone.muted ? 'MUTED' : 'ACTIVE')
        : 'UNKNOWN';
  const microphoneStatusRef = useRef(microphoneStatus);
  microphoneStatusRef.current = microphoneStatus;
  const [screenShareStatus, setScreenShareStatus] = useState(
    initialScreenCapability.supported ? 'INACTIVE' : 'UNAVAILABLE'
  );
  const [screenShareError, setScreenShareError] = useState(
    initialScreenCapability.supported ? '' : initialScreenCapability.reason
  );
  const [screenShareBusy, setScreenShareBusy] = useState(false);
  const [connectionQuality, setConnectionQuality] = useState('UNKNOWN');

  const [conversationExists, setConversationExists] = useState(false);
  const [messages, setMessages] = useState([]);
  const [lastViewedCount, setLastViewedCount] = useState(0);
  const [sendingReply, setSendingReply] = useState(false);
  const [replyError, setReplyError] = useState('');

  const [activeCall, setActiveCall] = useState(null);
  const [callActionBusy, setCallActionBusy] = useState(false);
  const [callError, setCallError] = useState('');

  // Cloudflare Realtime WebRTC connection state
  const pcRef = useRef(null);
  const cfSessionIdRef = useRef(null);
  const sdpQueueRef = useRef(createSerialQueue());
  const clonedVideoTrackRef = useRef(null);
  const clonedMicTrackRef = useRef(null);
  const preAuthorizedScreenStreamRef = useRef(null);
  const publishedTracksRef = useRef({ camera: null, microphone: null, screen: null });
  const screenSharePreGrantedRef = useRef(false);
  screenSharePreGrantedRef.current = screenSharePreGranted;
  const connectingRef = useRef(false);
  const reconnectTimerRef = useRef(null);
  const disconnectRecoveryTimerRef = useRef(null);
  const retryCountRef = useRef(0);
  const stableResetTimerRef = useRef(null);
  const lastOutboundBytesRef = useRef(0);
  const stalledHeartbeatCountRef = useRef(0);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const configLoadedOnceRef = useRef(false);
  const connectionQualityRef = useRef('UNKNOWN');
  const liveSessionIdRef = useRef(null);
  const connectionStatusRef = useRef('DISCONNECTED');
  const cameraStatusRef = useRef('UNKNOWN');
  const screenShareStatusRef = useRef(
    initialScreenCapability.supported ? 'INACTIVE' : 'UNAVAILABLE'
  );
  const intentionalScreenStopRef = useRef(false);
  const intentionalScreenStopReasonRef = useRef('');
  const privacyAcceptedRef = useRef(privacyAccepted);
  privacyAcceptedRef.current = privacyAccepted;

  // Dedicated Cloudflare WebRTC PeerConnection for accepted two-way audio call
  const audioPcRef = useRef(null);
  const audioCfSessionIdRef = useRef(null);
  const audioSdpQueueRef = useRef(createSerialQueue());
  const localCallMicTrackRef = useRef(null);
  const audioContainerRef = useRef(null);
  const connectedCallIdRef = useRef(null);
  const audioAdminSubscribedRef = useRef(false);

  const isOnExamRoute = location.pathname === '/exam' || location.pathname === '/proctoring-rules';
  const isActivelyWriting = Boolean(
    enabled &&
    isAuthenticated &&
    token &&
    location.pathname === '/exam' &&
    sessionId &&
    !submitted &&
    !examComplete &&
    !waitingForStart
  );
  const isActivelyWritingRef = useRef(isActivelyWriting);
  isActivelyWritingRef.current = isActivelyWriting;

  const updateConnectionState = useCallback((next) => {
    connectionStatusRef.current = next;
    setConnectionStatus(next);
  }, []);

  const updateCameraState = useCallback((next) => {
    cameraStatusRef.current = next;
    setCameraStatus(next);
  }, []);

  const updateScreenShareState = useCallback((next) => {
    screenShareStatusRef.current = next;
    setScreenShareStatus(next);
  }, []);

  // 1. Fetch feature flag, ICE servers, & privacy notice config (non-blocking)
  // Avoid resetting loaded config state during silent JWT token rotation mid-exam
  useEffect(() => {
    let cancelled = false;
    if (!isAuthenticated || !token) {
      configLoadedOnceRef.current = false;
      setEnabled(false);
      setConfigLoaded(true);
      return undefined;
    }
    if (configLoadedOnceRef.current) {
      return undefined;
    }
    setConfigLoaded(false);
    fetchLiveInvigilationConfig()
      .then((res) => {
        if (cancelled) return;
        configLoadedOnceRef.current = true;
        setEnabled(Boolean(res?.enabled));
        setConfigured(Boolean(res?.configured));
        setSfuProvider(resolveSfuProvider(res));
        if (Array.isArray(res?.iceServers)) setIceServers(res.iceServers);
        if (res?.privacyNotice) setPrivacyNotice(res.privacyNotice);
        setConfigLoaded(true);
      })
      .catch(() => {
        if (!cancelled) {
          setEnabled(false);
          setConfigLoaded(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, token]);

  const cleanupAudioCallRoom = useCallback(async (notifyClose = false) => {
    const callId = connectedCallIdRef.current;
    const audioSessionId = audioCfSessionIdRef.current;
    if (localCallMicTrackRef.current) {
      try {
        localCallMicTrackRef.current.stop();
      } catch {
        // Ignore
      }
      localCallMicTrackRef.current = null;
    }
    if (audioPcRef.current) {
      try {
        audioPcRef.current.getSenders().forEach((s) => s.track?.stop?.());
        audioPcRef.current.close();
      } catch {
        // Ignore
      }
      audioPcRef.current = null;
    }
    if (audioContainerRef.current) {
      audioContainerRef.current.innerHTML = '';
    }
    if (notifyClose && token && audioSessionId && callId) {
      closeStudentSfuTracks(token, { callId, sessionId: audioSessionId, force: true }).catch(() => {});
    }
    audioCfSessionIdRef.current = null;
    connectedCallIdRef.current = null;
    audioAdminSubscribedRef.current = false;
  }, [token]);

  const clearPreAuthorizedScreenShare = useCallback(() => {
    if (preAuthorizedScreenStreamRef.current) {
      try {
        preAuthorizedScreenStreamRef.current.getTracks().forEach((t) => t.stop());
      } catch {
        // Ignore
      }
      preAuthorizedScreenStreamRef.current = null;
    }
    publishedTracksRef.current.screen = null;
    setScreenSharePreGranted(false);
  }, []);

  // Stop any pre-exam screen share stream once the user leaves the exam flow or finishes
  useEffect(() => {
    const inExamFlow = ['/system-check', '/proctoring-rules', '/exam', '/summary'].includes(location.pathname);
    if (!isAuthenticated || submitted || examComplete || !inExamFlow) {
      clearPreAuthorizedScreenShare();
    }
  }, [isAuthenticated, submitted, examComplete, location.pathname, clearPreAuthorizedScreenShare]);

  const cleanupVideoRoom = useCallback(async (notifyBackend = false, keepPreAuthorizedScreen = false) => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (disconnectRecoveryTimerRef.current) {
      clearTimeout(disconnectRecoveryTimerRef.current);
      disconnectRecoveryTimerRef.current = null;
    }
    if (stableResetTimerRef.current) {
      clearTimeout(stableResetTimerRef.current);
      stableResetTimerRef.current = null;
    }
    lastOutboundBytesRef.current = 0;
    stalledHeartbeatCountRef.current = 0;

    const oldSessionId = cfSessionIdRef.current;
    const oldLiveSessionId = liveSessionIdRef.current;

    if (clonedVideoTrackRef.current) {
      try {
        clonedVideoTrackRef.current.stop();
      } catch {
        // Ignore
      }
      clonedVideoTrackRef.current = null;
    }
    if (clonedMicTrackRef.current) {
      try {
        clonedMicTrackRef.current.stop();
      } catch {
        // Ignore
      }
      clonedMicTrackRef.current = null;
    }

    if (pcRef.current) {
      if (['ACTIVE', 'INTERRUPTED'].includes(screenShareStatusRef.current) && !keepPreAuthorizedScreen) {
        intentionalScreenStopRef.current = true;
        intentionalScreenStopReasonRef.current = 'session_cleanup';
      }
      try {
        pcRef.current.oniceconnectionstatechange = null;
        pcRef.current.onconnectionstatechange = null;
        pcRef.current.close();
      } catch {
        // Ignore
      }
      pcRef.current = null;
    }

    publishedTracksRef.current = {
      camera: null,
      microphone: null,
      screen: keepPreAuthorizedScreen ? publishedTracksRef.current.screen : null
    };

    if (!keepPreAuthorizedScreen) {
      if (preAuthorizedScreenStreamRef.current) {
        try {
          preAuthorizedScreenStreamRef.current.getTracks().forEach((t) => t.stop());
        } catch {
          // Ignore
        }
        preAuthorizedScreenStreamRef.current = null;
      }
      setScreenSharePreGranted(false);
      updateScreenShareState(screenShareCapability.supported ? 'INACTIVE' : 'UNAVAILABLE');
    }

    intentionalScreenStopRef.current = false;
    intentionalScreenStopReasonRef.current = '';

    const authTok = tokenRef.current;
    if (notifyBackend && authTok && oldLiveSessionId) {
      try {
        if (oldSessionId) {
          await closeStudentSfuTracks(authTok, {
            liveSessionId: oldLiveSessionId,
            sessionId: oldSessionId,
            force: true,
            stopReason: 'session_ended'
          }).catch(() => {});
        }
        await leaveLiveInvigilationSession(authTok, {
          liveSessionId: oldLiveSessionId,
          dedupeKey: `leave:${oldLiveSessionId}:${Date.now()}`
        });
      } catch {
        // Non-blocking
      }
    }

    cfSessionIdRef.current = null;
    liveSessionIdRef.current = null;
    updateConnectionState('DISCONNECTED');
  }, [screenShareCapability.supported, updateConnectionState, updateScreenShareState]);

  // 2. Acquire cloned camera MediaStreamTrack without disrupting ExamPage's primary stream
  const acquireClonedCameraTrack = useCallback(async () => {
    const existingStream = camera?.stream;
    const primaryTrack = existingStream?.getVideoTracks?.()?.find((t) => t.readyState === 'live' && t.enabled);
    if (primaryTrack && typeof primaryTrack.clone === 'function') {
      return primaryTrack.clone();
    }
    if (typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia) {
      const fallbackStream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 640 },
          height: { ideal: 360 },
          frameRate: { ideal: 15, max: 20 }
        },
        audio: false
      });
      const track = fallbackStream.getVideoTracks()[0];
      if (track) return track;
    }
    throw new Error('Camera track unavailable');
  }, [camera?.stream]);

  // Acquire monitoring microphone track only when microphone permission was already granted
  const acquireMonitoringMicTrack = useCallback(async () => {
    if (!microphone?.ready || microphoneStatusRef.current === 'DENIED') return null;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return null;
    try {
      const micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        },
        video: false
      });
      const track = micStream.getAudioTracks()[0] || null;
      return track;
    } catch {
      return null;
    }
  }, [microphone?.ready]);

  // Helper to attach remote admin audio in an active two-way call over Cloudflare SFU
  const trySubscribeAdminCallAudio = useCallback(async (callId, audioSessionId) => {
    if (!token || !callId || !audioSessionId || !audioPcRef.current || audioAdminSubscribedRef.current) return;
    try {
      await audioSdpQueueRef.current(async () => {
        if (
          audioAdminSubscribedRef.current ||
          !audioPcRef.current ||
          audioPcRef.current.signalingState === 'closed' ||
          connectedCallIdRef.current !== callId
        ) {
          return;
        }
        const subRes = await subscribeStudentAudioCallTrack(token, {
          callId,
          sessionId: audioSessionId
        });
        if (!subRes?.waitingForAdmin && subRes?.sessionDescription?.sdp) {
          await completeRemoteSubscriptionSfu({
            pc: audioPcRef.current,
            enqueue: null,
            sessionDescription: subRes.sessionDescription,
            requiresImmediateRenegotiation: subRes.requiresImmediateRenegotiation,
            renegotiateFn: ({ sessionDescription }) =>
              renegotiateStudentSfuSession(token, {
                callId,
                sessionId: audioSessionId,
                sessionDescription
              })
          });
          audioAdminSubscribedRef.current = true;
        }
      });
    } catch {
      // Admin may not have published yet; polling will retry cleanly
    }
  }, [token]);

  // 3. Poll inbox for admin-initiated messages and audio call requests
  const syncInbox = useCallback(async () => {
    if (!enabled || !token || !isActivelyWriting) return;
    try {
      const res = await fetchStudentInvigilationInbox(token);
      if (!res?.success) return;
      setConversationExists(Boolean(res.conversationExists));
      setMessages(Array.isArray(res.messages) ? res.messages : []);
      const nextCall = res.activeCall || null;
      setActiveCall(nextCall);
      if (!nextCall && connectedCallIdRef.current) {
        cleanupAudioCallRoom(false);
      } else if (nextCall?.call_status === 'ACTIVE' && connectedCallIdRef.current === nextCall.id && !audioAdminSubscribedRef.current && audioCfSessionIdRef.current) {
        trySubscribeAdminCallAudio(nextCall.id, audioCfSessionIdRef.current);
      }
    } catch {
      // Never disrupt the exam on polling errors
    }
  }, [enabled, token, isActivelyWriting, cleanupAudioCallRoom, trySubscribeAdminCallAudio]);

  // Publish live screen track into an active PeerConnection via Cloudflare SFU
  const publishScreenTrackIntoSfu = useCallback(async (screenTrack, liveSessId, cfSessId) => {
    const pc = pcRef.current;
    if (!pc || pc.signalingState === 'closed' || !cfSessId || !liveSessId || !screenTrack || screenTrack.readyState !== 'live') {
      return null;
    }
    const results = await publishTracksOverSfu({
      pc,
      enqueue: sdpQueueRef.current,
      items: [{ track: screenTrack, kind: 'screen', maxBitrate: 700_000 }],
      publishFn: ({ sessionDescription, tracks }) =>
        publishStudentSfuTracks(token, {
          liveSessionId: liveSessId,
          sessionId: cfSessId,
          sessionDescription,
          tracks
        }),
      renegotiateFn: ({ sessionDescription }) =>
        renegotiateStudentSfuSession(token, {
          liveSessionId: liveSessId,
          sessionId: cfSessId,
          sessionDescription
        })
    });
    const published = results[0] || null;
    if (published) {
      publishedTracksRef.current.screen = published;
    }
    return published;
  }, [token]);

  // 4. Connect to Cloudflare Realtime SFU and publish Camera (+ Microphone + Screen if pre-authorized)
  const connectVideoInvigilation = useCallback(async () => {
    if (!isActivelyWriting || connectingRef.current || pcRef.current || liveSessionIdRef.current) return;
    connectingRef.current = true;
    updateConnectionState('CONNECTING');

    let rawCamTrack = null;
    let rawMicTrack = null;
    try {
      rawCamTrack = await acquireClonedCameraTrack();
      clonedVideoTrackRef.current = rawCamTrack;
      updateCameraState('ACTIVE');

      rawCamTrack.addEventListener('ended', () => {
        updateCameraState('DISABLED');
        const camPub = publishedTracksRef.current.camera;
        publishedTracksRef.current.camera = null;
        const authTok = tokenRef.current;
        if (authTok && liveSessionIdRef.current) {
          if (cfSessionIdRef.current && camPub?.mid) {
            closeStudentSfuTracks(authTok, {
              liveSessionId: liveSessionIdRef.current,
              sessionId: cfSessionIdRef.current,
              kinds: ['camera'],
              mids: [camPub.mid],
              force: true,
              stopReason: 'camera_track_ended'
            }).catch(() => {});
          }
          updateLiveInvigilationStatus(authTok, {
            liveSessionId: liveSessionIdRef.current,
            connectionStatus: connectionStatusRef.current,
            cameraStatus: 'DISABLED',
            dedupeKey: `cam-ended:${Date.now()}`
          }).catch(() => {});
        }
      });
    } catch (camErr) {
      const denied = camErr?.name === 'NotAllowedError' || camErr?.name === 'PermissionDeniedError';
      const nextCamStatus = denied ? 'DENIED' : 'ERROR';
      updateCameraState(nextCamStatus);
      updateConnectionState('FAILED');
      const authTok = tokenRef.current;
      if (authTok) {
        updateLiveInvigilationStatus(authTok, {
          liveSessionId: liveSessionIdRef.current,
          connectionStatus: 'FAILED',
          cameraStatus: nextCamStatus,
          cameraPermission: denied ? 'DENIED' : 'PROMPT',
          dedupeKey: `cam-fail:${Date.now()}`
        }).catch(() => {});
      }
      connectingRef.current = false;
      return;
    }

    if (!configured) {
      updateConnectionState('DISCONNECTED');
      connectingRef.current = false;
      return;
    }

    rawMicTrack = await acquireMonitoringMicTrack();
    if (rawMicTrack) {
      clonedMicTrackRef.current = rawMicTrack;
      rawMicTrack.addEventListener('ended', () => {
        const micPub = publishedTracksRef.current.microphone;
        publishedTracksRef.current.microphone = null;
        const authTok = tokenRef.current;
        if (authTok && liveSessionIdRef.current && cfSessionIdRef.current && micPub?.mid) {
          closeStudentSfuTracks(authTok, {
            liveSessionId: liveSessionIdRef.current,
            sessionId: cfSessionIdRef.current,
            kinds: ['microphone'],
            mids: [micPub.mid],
            force: true,
            stopReason: 'mic_track_ended'
          }).catch(() => {});
          updateLiveInvigilationStatus(authTok, {
            liveSessionId: liveSessionIdRef.current,
            microphoneStatus: 'UNAVAILABLE'
          }).catch(() => {});
        }
      });
    }

    try {
      const preStream = preAuthorizedScreenStreamRef.current;
      const preScreenTrack = preStream?.getVideoTracks?.()?.find((t) => t.readyState === 'live') || null;
      const issued = await createStudentSfuSession(tokenRef.current, {
        privacyNoticeAccepted: privacyAcceptedRef.current,
        cameraPermission: 'GRANTED',
        microphonePermission: microphoneStatusRef.current === 'DENIED' ? 'DENIED' : microphoneStatusRef.current === 'UNKNOWN' ? 'PROMPT' : 'GRANTED',
        microphoneStatus: microphoneStatusRef.current,
        screenSharePermission: preScreenTrack || screenSharePreGrantedRef.current ? 'GRANTED' : (screenShareCapability.supported ? 'PROMPT' : 'UNAVAILABLE'),
        monitoringPlatform: screenShareCapability.monitoringPlatform,
        capabilities: screenShareCapability.capabilities,
        deviceInfo: screenShareCapability.deviceInfo,
        browserInfo: screenShareCapability.browserInfo
      });

      const activeCfSessionId = issued.cfSessionId || issued.sessionId;
      cfSessionIdRef.current = activeCfSessionId;
      liveSessionIdRef.current = issued.liveSessionId;
      setLiveSessionId(issued.liveSessionId);
      if (issued.privacyNotice) setPrivacyNotice(issued.privacyNotice);

      if (!screenShareCapability.supported) {
        updateScreenShareState('UNAVAILABLE');
        reportScreenShareEvent(tokenRef.current, {
          liveSessionId: issued.liveSessionId,
          status: 'UNAVAILABLE',
          permissionStatus: 'UNAVAILABLE',
          stopReason: screenShareCapability.reasonCode,
          monitoringPlatform: screenShareCapability.monitoringPlatform,
          capabilities: screenShareCapability.capabilities,
          deviceInfo: screenShareCapability.deviceInfo,
          browserInfo: screenShareCapability.browserInfo,
          dedupeKey: `ss-unavail:${issued.liveSessionId}`
        }).catch(() => {});
      }

      const resolvedIce = Array.isArray(issued.iceServers) && issued.iceServers.length ? issued.iceServers : iceServers;
      const pc = createCloudflarePeerConnection(resolvedIce);
      sdpQueueRef.current = createSerialQueue();
      pcRef.current = pc;

      const scheduleStudentReconnect = (reasonTag, delayOverrideMs = null) => {
        if (reconnectTimerRef.current || !isActivelyWritingRef.current) return;
        if (retryCountRef.current >= STUDENT_RETRY_MAX_ATTEMPTS) {
          updateConnectionState('FAILED');
          return;
        }
        const attempt = retryCountRef.current;
        retryCountRef.current += 1;
        const delayMs = delayOverrideMs !== null ? delayOverrideMs : computeBackoffWithJitter(attempt);
        reconnectTimerRef.current = setTimeout(async () => {
          reconnectTimerRef.current = null;
          await cleanupVideoRoom(false, Boolean(preAuthorizedScreenStreamRef.current));
          if (isActivelyWritingRef.current) {
            connectVideoInvigilation();
          }
        }, delayMs);
        void reasonTag;
      };

      const handleIceLoss = () => {
        if (pcRef.current !== pc || !isActivelyWritingRef.current) return;
        const activeToken = tokenRef.current;
        const iceState = pc.iceConnectionState;
        const connState = pc.connectionState;
        if (iceState === 'connected' || iceState === 'completed' || connState === 'connected') {
          if (disconnectRecoveryTimerRef.current) {
            clearTimeout(disconnectRecoveryTimerRef.current);
            disconnectRecoveryTimerRef.current = null;
          }
          if (!stableResetTimerRef.current) {
            stableResetTimerRef.current = setTimeout(() => {
              stableResetTimerRef.current = null;
              if (pcRef.current === pc && ['connected', 'completed'].includes(pc.iceConnectionState)) {
                retryCountRef.current = 0;
              }
            }, 5000);
          }
          if (connectionStatusRef.current !== 'CONNECTED') {
            updateConnectionState('CONNECTED');
            const hadInterruptedScreen = screenShareStatusRef.current === 'INTERRUPTED';
            const liveScreen = preAuthorizedScreenStreamRef.current?.getVideoTracks?.()?.find((t) => t.readyState === 'live');
            const nextSsStatus = hadInterruptedScreen ? (liveScreen ? 'ACTIVE' : 'STOPPED') : undefined;
            if (nextSsStatus) updateScreenShareState(nextSsStatus);
            if (activeToken) {
              updateLiveInvigilationStatus(activeToken, {
                liveSessionId: issued.liveSessionId,
                connectionStatus: 'CONNECTED',
                cameraStatus: cameraStatusRef.current,
                ...(nextSsStatus ? { screenShareStatus: nextSsStatus, stopReason: 'network_recovered' } : {}),
                dedupeKey: `reconn:${Date.now()}`
              }).catch(() => {});
            }
          }
          return;
        }

        if (stableResetTimerRef.current) {
          clearTimeout(stableResetTimerRef.current);
          stableResetTimerRef.current = null;
        }

        if (iceState === 'disconnected' || connState === 'disconnected') {
          updateConnectionState('RECONNECTING');
          const wasSharing = screenShareStatusRef.current === 'ACTIVE';
          if (wasSharing) updateScreenShareState('INTERRUPTED');
          if (activeToken) {
            updateLiveInvigilationStatus(activeToken, {
              liveSessionId: issued.liveSessionId,
              connectionStatus: 'RECONNECTING',
              cameraStatus: cameraStatusRef.current,
              ...(wasSharing ? { screenShareStatus: 'INTERRUPTED', stopReason: 'network_reconnecting' } : {})
            }).catch(() => {});
          }

          if (!disconnectRecoveryTimerRef.current) {
            disconnectRecoveryTimerRef.current = setTimeout(() => {
              disconnectRecoveryTimerRef.current = null;
              if (
                pcRef.current === pc &&
                isActivelyWritingRef.current &&
                ['disconnected', 'failed', 'closed'].includes(pc.iceConnectionState)
              ) {
                scheduleStudentReconnect('ice_disconnected_timeout', computeBackoffWithJitter(retryCountRef.current));
              }
            }, 4000);
          }
          return;
        }

        if (iceState === 'failed' || connState === 'failed' || iceState === 'closed' || connState === 'closed') {
          updateConnectionState('RECONNECTING');
          const wasSharing = screenShareStatusRef.current === 'ACTIVE';
          if (wasSharing) updateScreenShareState('INTERRUPTED');
          if (activeToken) {
            updateLiveInvigilationStatus(activeToken, {
              liveSessionId: issued.liveSessionId,
              connectionStatus: 'RECONNECTING',
              cameraStatus: cameraStatusRef.current,
              ...(wasSharing ? { screenShareStatus: 'INTERRUPTED', stopReason: 'ice_failed' } : {})
            }).catch(() => {});
          }
          scheduleStudentReconnect('ice_failed');
        }
      };

      pc.oniceconnectionstatechange = handleIceLoss;
      pc.onconnectionstatechange = handleIceLoss;

      const initialItems = [{ track: rawCamTrack, kind: 'camera', maxBitrate: 350_000 }];
      if (rawMicTrack && rawMicTrack.readyState === 'live') {
        initialItems.push({ track: rawMicTrack, kind: 'microphone', maxBitrate: 48_000 });
      }
      if (preScreenTrack) {
        initialItems.push({ track: preScreenTrack, kind: 'screen', maxBitrate: 700_000 });
      }

      const published = await publishTracksOverSfu({
        pc,
        enqueue: sdpQueueRef.current,
        items: initialItems,
        publishFn: ({ sessionDescription, tracks }) =>
          publishStudentSfuTracks(tokenRef.current, {
            liveSessionId: issued.liveSessionId,
            sessionId: activeCfSessionId,
            sessionDescription,
            tracks
          }),
        renegotiateFn: ({ sessionDescription }) =>
          renegotiateStudentSfuSession(tokenRef.current, {
            liveSessionId: issued.liveSessionId,
            sessionId: activeCfSessionId,
            sessionDescription
          })
      });

      for (const pub of published) {
        publishedTracksRef.current[pub.kind] = pub;
      }
      if (preScreenTrack && publishedTracksRef.current.screen) {
        updateScreenShareState('ACTIVE');
      }

      await joinLiveInvigilationSession(tokenRef.current, {
        liveSessionId: issued.liveSessionId,
        cameraStatus: 'ACTIVE',
        cameraPermission: 'GRANTED',
        microphoneStatus: microphoneStatusRef.current,
        monitoringPlatform: screenShareCapability.monitoringPlatform,
        capabilities: screenShareCapability.capabilities,
        dedupeKey: `join:${issued.liveSessionId}:${Date.now()}`
      });
      updateConnectionState('CONNECTED');
    } catch {
      updateConnectionState('FAILED');
      const latestTok = tokenRef.current;
      if (latestTok && liveSessionIdRef.current) {
        updateLiveInvigilationStatus(latestTok, {
          liveSessionId: liveSessionIdRef.current,
          connectionStatus: 'FAILED',
          cameraStatus: cameraStatusRef.current,
          dedupeKey: `sfu-fail:${Date.now()}`
        }).catch(() => {});
      }
      if (pcRef.current) {
        try { pcRef.current.close(); } catch {}
        pcRef.current = null;
      }
      cfSessionIdRef.current = null;
      liveSessionIdRef.current = null;
      if (rawCamTrack) {
        try { rawCamTrack.stop(); } catch {}
      }
      if (rawMicTrack) {
        try { rawMicTrack.stop(); } catch {}
      }
      clonedVideoTrackRef.current = null;
      clonedMicTrackRef.current = null;
      if (isActivelyWritingRef.current && retryCountRef.current < STUDENT_RETRY_MAX_ATTEMPTS && !reconnectTimerRef.current) {
        const attempt = retryCountRef.current;
        retryCountRef.current += 1;
        reconnectTimerRef.current = setTimeout(() => {
          reconnectTimerRef.current = null;
          if (isActivelyWritingRef.current && !pcRef.current && !connectingRef.current) {
            connectVideoInvigilation();
          }
        }, computeBackoffWithJitter(attempt));
      }
    } finally {
      connectingRef.current = false;
    }
  }, [
    isActivelyWriting,
    configured,
    iceServers,
    acquireClonedCameraTrack,
    acquireMonitoringMicTrack,
    screenShareCapability,
    cleanupVideoRoom,
    updateConnectionState,
    updateCameraState,
    updateScreenShareState
  ]);

  useEffect(() => {
    if (isActivelyWriting) {
      connectVideoInvigilation();
    } else {
      cleanupVideoRoom(true, false);
      cleanupAudioCallRoom(true);
    }
    return () => {
      if (!isActivelyWriting) {
        cleanupVideoRoom(false, false);
        cleanupAudioCallRoom(false);
      }
    };
  }, [isActivelyWriting, connectVideoInvigilation, cleanupVideoRoom, cleanupAudioCallRoom]);

  // 5. Periodic heartbeat + WebRTC quality/outbound telemetry + inbox polling + visibility recovery while writing
  useEffect(() => {
    if (!isActivelyWriting) return undefined;
    syncInbox();
    const inboxTimer = setInterval(syncInbox, 4000);
    const heartbeatTimer = setInterval(async () => {
      const authTok = tokenRef.current;
      if (!authTok) return;
      const curPc = pcRef.current;
      const pcBroken =
        !curPc ||
        curPc.signalingState === 'closed' ||
        curPc.connectionState === 'closed' ||
        curPc.connectionState === 'failed' ||
        curPc.iceConnectionState === 'closed' ||
        curPc.iceConnectionState === 'failed' ||
        connectionStatusRef.current === 'DISCONNECTED' ||
        connectionStatusRef.current === 'FAILED';
      if (isActivelyWritingRef.current && pcBroken) {
        if (retryCountRef.current < STUDENT_RETRY_MAX_ATTEMPTS && !connectingRef.current && !reconnectTimerRef.current) {
          await cleanupVideoRoom(false, Boolean(preAuthorizedScreenStreamRef.current));
          if (isActivelyWritingRef.current) connectVideoInvigilation();
        }
        return;
      }
      if (!liveSessionIdRef.current) return;

      // Verify outbound RTP packets are flowing cleanly while PeerConnection reports CONNECTED
      const pc = pcRef.current;
      if (pc && connectionStatusRef.current === 'CONNECTED' && cameraStatusRef.current === 'ACTIVE' && typeof pc.getStats === 'function') {
        try {
          const stats = await pc.getStats();
          let bytesSent = 0;
          stats.forEach((rep) => {
            if (rep.type === 'outbound-rtp' && rep.kind === 'video' && typeof rep.bytesSent === 'number') {
              bytesSent += rep.bytesSent;
            }
          });
          if (bytesSent > 0 && bytesSent === lastOutboundBytesRef.current) {
            stalledHeartbeatCountRef.current += 1;
          } else {
            lastOutboundBytesRef.current = bytesSent;
            stalledHeartbeatCountRef.current = 0;
          }
          if (stalledHeartbeatCountRef.current >= 2 && retryCountRef.current < STUDENT_RETRY_MAX_ATTEMPTS) {
            stalledHeartbeatCountRef.current = 0;
            retryCountRef.current += 1;
            await cleanupVideoRoom(false, Boolean(preAuthorizedScreenStreamRef.current));
            if (isActivelyWritingRef.current) connectVideoInvigilation();
            return;
          }
        } catch {
          // Non-blocking
        }
      }

      const quality = pcRef.current ? await measurePeerConnectionQuality(pcRef.current) : connectionQualityRef.current;
      if (quality && quality !== 'UNKNOWN') {
        connectionQualityRef.current = quality;
        setConnectionQuality(quality);
      }
      updateLiveInvigilationStatus(authTok, {
        liveSessionId: liveSessionIdRef.current,
        connectionStatus: connectionStatusRef.current,
        cameraStatus: cameraStatusRef.current,
        microphoneStatus: microphoneStatusRef.current,
        connectionQuality: quality,
        monitoringPlatform: screenShareCapability.monitoringPlatform,
        capabilities: screenShareCapability.capabilities
      }).catch(() => {});
    }, 15000);

    const onOffline = () => {
      if (!isActivelyWritingRef.current || !pcRef.current) return;
      updateConnectionState('RECONNECTING');
      if (screenShareStatusRef.current === 'ACTIVE') {
        updateScreenShareState('INTERRUPTED');
      }
      const authTok = tokenRef.current;
      if (authTok && liveSessionIdRef.current) {
        updateLiveInvigilationStatus(authTok, {
          liveSessionId: liveSessionIdRef.current,
          connectionStatus: 'RECONNECTING',
          cameraStatus: cameraStatusRef.current,
          ...(screenShareStatusRef.current === 'INTERRUPTED'
            ? { screenShareStatus: 'INTERRUPTED', stopReason: 'browser_offline' }
            : {})
        }).catch(() => {});
      }
    };
    const onOnline = async () => {
      if (!isActivelyWritingRef.current) return;
      retryCountRef.current = 0;
      await cleanupVideoRoom(false, Boolean(preAuthorizedScreenStreamRef.current));
      if (isActivelyWritingRef.current) {
        connectVideoInvigilation();
      }
    };
    const onVisibilityChange = async () => {
      if (document.hidden || !isActivelyWritingRef.current) return;
      const pc = pcRef.current;
      const camEnded = clonedVideoTrackRef.current?.readyState === 'ended';
      const pcBroken = !pc || ['failed', 'closed', 'disconnected'].includes(pc.iceConnectionState);
      if ((camEnded || pcBroken) && !connectingRef.current) {
        retryCountRef.current = 0;
        await cleanupVideoRoom(false, Boolean(preAuthorizedScreenStreamRef.current));
        if (isActivelyWritingRef.current) {
          connectVideoInvigilation();
        }
      }
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibilityChange);

    const trackWatchTimer = setInterval(async () => {
      const authTok = tokenRef.current;
      const curPc = pcRef.current;
      const pcClosedOrFailed =
        curPc &&
        (curPc.signalingState === 'closed' ||
          curPc.connectionState === 'closed' ||
          curPc.connectionState === 'failed' ||
          curPc.iceConnectionState === 'closed' ||
          curPc.iceConnectionState === 'failed');
      if (
        pcClosedOrFailed &&
        isActivelyWritingRef.current &&
        !connectingRef.current &&
        !reconnectTimerRef.current &&
        retryCountRef.current < STUDENT_RETRY_MAX_ATTEMPTS
      ) {
        updateConnectionState('RECONNECTING');
        const hadActiveScreen = screenShareStatusRef.current === 'ACTIVE';
        if (hadActiveScreen) updateScreenShareState('INTERRUPTED');
        if (authTok && liveSessionIdRef.current) {
          updateLiveInvigilationStatus(authTok, {
            liveSessionId: liveSessionIdRef.current,
            connectionStatus: 'RECONNECTING',
            cameraStatus: cameraStatusRef.current,
            ...(hadActiveScreen ? { screenShareStatus: 'INTERRUPTED', stopReason: 'pc_closed' } : {})
          }).catch(() => {});
        }
        retryCountRef.current += 1;
        await cleanupVideoRoom(false, Boolean(preAuthorizedScreenStreamRef.current));
        if (isActivelyWritingRef.current) {
          connectVideoInvigilation();
        }
        return;
      }
      const camTrack = clonedVideoTrackRef.current;
      if (camTrack && camTrack.readyState === 'ended' && cameraStatusRef.current === 'ACTIVE') {
        updateCameraState('DISABLED');
        const camPub = publishedTracksRef.current.camera;
        publishedTracksRef.current.camera = null;
        if (authTok && liveSessionIdRef.current) {
          if (cfSessionIdRef.current && camPub?.mid) {
            closeStudentSfuTracks(authTok, {
              liveSessionId: liveSessionIdRef.current,
              sessionId: cfSessionIdRef.current,
              kinds: ['camera'],
              mids: [camPub.mid],
              force: true,
              stopReason: 'camera_track_ended'
            }).catch(() => {});
          }
          updateLiveInvigilationStatus(authTok, {
            liveSessionId: liveSessionIdRef.current,
            connectionStatus: connectionStatusRef.current,
            cameraStatus: 'DISABLED',
            dedupeKey: `cam-watch-ended:${Date.now()}`
          }).catch(() => {});
        }
      }

      const scrTrack = preAuthorizedScreenStreamRef.current?.getVideoTracks?.()?.[0];
      if (scrTrack && scrTrack.readyState === 'ended' && screenShareStatusRef.current === 'ACTIVE') {
        const scrPub = publishedTracksRef.current.screen;
        publishedTracksRef.current.screen = null;
        updateScreenShareState('STOPPED');
        if (authTok && liveSessionIdRef.current && cfSessionIdRef.current && scrPub?.mid) {
          closeStudentSfuTracks(authTok, {
            liveSessionId: liveSessionIdRef.current,
            sessionId: cfSessionIdRef.current,
            kinds: ['screen'],
            mids: [scrPub.mid],
            force: true,
            stopReason: 'screen_track_ended'
          }).catch(() => {});
        }
      }
    }, 1500);

    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      clearInterval(trackWatchTimer);
      clearInterval(inboxTimer);
      clearInterval(heartbeatTimer);
    };
  }, [isActivelyWriting, syncInbox, connectVideoInvigilation, cleanupVideoRoom, screenShareCapability, updateConnectionState, updateCameraState, updateScreenShareState]);

  const handleAcceptPrivacyNotice = useCallback(() => {
    setPrivacyAccepted(true);
    try {
      sessionStorage.setItem(PRIVACY_STORAGE_KEY, 'true');
    } catch {
      // Ignore
    }
    if (token && liveSessionIdRef.current) {
      updateLiveInvigilationStatus(token, {
        liveSessionId: liveSessionIdRef.current,
        connectionStatus: connectionStatusRef.current,
        cameraStatus: cameraStatusRef.current,
        cameraPermission: cameraStatusRef.current === 'ACTIVE' ? 'GRANTED' : 'PROMPT'
      }).catch(() => {});
    }
  }, [token]);

  const handleMarkMessagesViewed = useCallback(() => {
    const adminMessagesCount = messages.filter((m) => m.sender_role === 'ADMIN').length;
    setLastViewedCount(adminMessagesCount);
  }, [messages]);

  const handleSendReply = useCallback(async (messageText) => {
    if (!token || !conversationExists) return false;
    setSendingReply(true);
    setReplyError('');
    try {
      const clientMessageId = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : undefined;
      const res = await replyToInvigilationMessage(token, { messageText, clientMessageId });
      if (res?.message) {
        setMessages((prev) => (prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message]));
      }
      return true;
    } catch (err) {
      setReplyError(err?.message || 'Unable to send reply');
      return false;
    } finally {
      setSendingReply(false);
    }
  }, [token, conversationExists]);

  // 6. Accept incoming two-way audio call over Cloudflare Realtime SFU
  const handleAcceptCall = useCallback(async () => {
    if (!token || !activeCall?.id || callActionBusy) return;
    setCallActionBusy(true);
    setCallError('');

    let micStream = null;
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        },
        video: false
      });
    } catch {
      setCallError('Microphone permission was denied. Declining audio request.');
      try {
        await declineInvigilationAudioCall(token, activeCall.id, { microphonePermission: 'DENIED' });
        setActiveCall(null);
      } catch {
        // Ignore
      }
      setCallActionBusy(false);
      return;
    }

    try {
      const res = await acceptInvigilationAudioCall(token, activeCall.id);
      setActiveCall(res.call);

      await cleanupAudioCallRoom(false);
      const audioSessionId = res?.audio?.sessionId;
      const callIce = res?.audio?.iceServers || iceServers;
      const audioPc = createCloudflarePeerConnection(callIce);
      audioSdpQueueRef.current = createSerialQueue();
      audioPcRef.current = audioPc;
      audioCfSessionIdRef.current = audioSessionId;
      connectedCallIdRef.current = activeCall.id;

      audioPc.ontrack = (evt) => {
        if (evt.track?.kind === 'audio' && audioContainerRef.current) {
          audioContainerRef.current.innerHTML = '';
          const audioEl = document.createElement('audio');
          audioEl.autoplay = true;
          audioEl.playsInline = true;
          audioEl.setAttribute('data-remote-audio', 'admin');
          audioEl.srcObject = new MediaStream([evt.track]);
          audioContainerRef.current.appendChild(audioEl);
          audioEl.play?.().catch(() => {});
        }
      };

      const rawMicTrack = micStream.getAudioTracks()[0];
      if (rawMicTrack && audioSessionId) {
        localCallMicTrackRef.current = rawMicTrack;
        await publishTracksOverSfu({
          pc: audioPc,
          enqueue: audioSdpQueueRef.current,
          items: [{ track: rawMicTrack, kind: 'call_audio', maxBitrate: 48_000 }],
          publishFn: ({ sessionDescription, tracks }) =>
            publishStudentSfuTracks(token, {
              callId: activeCall.id,
              sessionId: audioSessionId,
              sessionDescription,
              tracks
            }),
          renegotiateFn: ({ sessionDescription }) =>
            renegotiateStudentSfuSession(token, {
              callId: activeCall.id,
              sessionId: audioSessionId,
              sessionDescription
            })
        });
      }

      if (audioSessionId) {
        await trySubscribeAdminCallAudio(activeCall.id, audioSessionId);
      }
    } catch {
      connectedCallIdRef.current = activeCall.id;
    } finally {
      setCallActionBusy(false);
    }
  }, [token, activeCall, callActionBusy, iceServers, cleanupAudioCallRoom, trySubscribeAdminCallAudio]);

  const handleDeclineCall = useCallback(async () => {
    if (!token || !activeCall?.id || callActionBusy) return;
    setCallActionBusy(true);
    setCallError('');
    try {
      await declineInvigilationAudioCall(token, activeCall.id, { microphonePermission: 'PROMPT' });
      await cleanupAudioCallRoom(false);
      setActiveCall(null);
    } catch (err) {
      setCallError(err?.message || 'Unable to decline call');
    } finally {
      setCallActionBusy(false);
    }
  }, [token, activeCall, callActionBusy, cleanupAudioCallRoom]);

  const handleEndCall = useCallback(async () => {
    if (!token || !activeCall?.id || callActionBusy) return;
    setCallActionBusy(true);
    try {
      await endInvigilationAudioCall(token, activeCall.id);
    } catch {
      // Always clean up local microphone track
    } finally {
      await cleanupAudioCallRoom(false);
      setActiveCall(null);
      setCallActionBusy(false);
    }
  }, [token, activeCall, callActionBusy, cleanupAudioCallRoom]);

  const handleRetryVideo = useCallback(async () => {
    retryCountRef.current = 0;
    await cleanupVideoRoom(false, Boolean(preAuthorizedScreenStreamRef.current));
    await connectVideoInvigilation();
  }, [cleanupVideoRoom, connectVideoInvigilation]);

  const requestScreenSharePermission = useCallback(async ({ force = false } = {}) => {
    if (screenShareBusy) return { granted: screenSharePreGrantedRef.current, supported: screenShareCapability.supported };
    if (!screenShareCapability.supported) {
      updateScreenShareState('UNAVAILABLE');
      setScreenShareError(screenShareCapability.reason);
      return { granted: false, supported: false };
    }
    if (screenShareCapability.monitoringPlatform === 'ANDROID_APP') {
      setScreenShareBusy(true);
      setScreenShareError('');
      try {
        const res = await requestAndroidScreenCapture({ liveSessionId: liveSessionIdRef.current });
        if (res.granted) {
          setScreenSharePreGranted(true);
          updateScreenShareState('ACTIVE');
          return { granted: true, supported: true };
        }
        setScreenSharePreGranted(false);
        updateScreenShareState('DENIED');
        setScreenShareError('Android screen capture permission (MediaProjection) was denied.');
        return { granted: false, supported: true };
      } catch {
        setScreenSharePreGranted(false);
        updateScreenShareState('ERROR');
        setScreenShareError('Unable to initiate Android native screen capture.');
        return { granted: false, supported: true };
      } finally {
        setScreenShareBusy(false);
      }
    }
    const existingTrack = preAuthorizedScreenStreamRef.current?.getVideoTracks?.()?.find((t) => t.readyState === 'live');
    if (existingTrack && !force) {
      setScreenSharePreGranted(true);
      updateScreenShareState('ACTIVE');
      setScreenShareError('');
      return { granted: true, supported: true };
    }
    if (typeof navigator === 'undefined' || typeof navigator.mediaDevices?.getDisplayMedia !== 'function') {
      updateScreenShareState('UNAVAILABLE');
      setScreenShareError('Screen sharing is not supported in this browser.');
      return { granted: false, supported: false };
    }

    setScreenShareBusy(true);
    setScreenShareError('');
    try {
      let stream;
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: { cursor: 'always' },
          audio: false,
          selfBrowserSurface: 'exclude'
        });
      } catch (optErr) {
        if (optErr?.name === 'TypeError' || optErr?.name === 'OverconstrainedError') {
          stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
        } else {
          throw optErr;
        }
      }

      const track = stream?.getVideoTracks?.()?.[0];
      if (!track || track.readyState !== 'live') {
        stream?.getTracks?.().forEach((t) => t.stop());
        clearPreAuthorizedScreenShare();
        updateScreenShareState('STOPPED');
        setScreenShareError('No live screen stream was selected. Please allow screen sharing to continue.');
        return { granted: false, supported: true };
      }

      clearPreAuthorizedScreenShare();
      preAuthorizedScreenStreamRef.current = stream;
      setScreenSharePreGranted(true);
      updateScreenShareState('ACTIVE');

      track.addEventListener('ended', () => {
        if (preAuthorizedScreenStreamRef.current !== stream) return;
        const pub = publishedTracksRef.current.screen;
        const reason = intentionalScreenStopRef.current
          ? (intentionalScreenStopReasonRef.current || 'student_stopped')
          : 'browser_stopped';
        if (pub) {
          try { pub.sender?.replaceTrack(null); } catch {}
          try { pub.transceiver?.stop?.(); } catch {}
        }
        clearPreAuthorizedScreenShare();
        if (token && liveSessionIdRef.current && cfSessionIdRef.current && pub?.mid) {
          closeStudentSfuTracks(token, {
            liveSessionId: liveSessionIdRef.current,
            sessionId: cfSessionIdRef.current,
            kinds: ['screen'],
            mids: [pub.mid],
            force: true,
            stopReason: reason
          }).catch(() => {});
        }
        if (!intentionalScreenStopRef.current) {
          updateScreenShareState('STOPPED');
          setScreenShareError('Screen sharing stopped. Allow screen sharing again to continue.');
        }
      });

      if (
        pcRef.current &&
        pcRef.current.signalingState !== 'closed' &&
        liveSessionIdRef.current &&
        cfSessionIdRef.current &&
        !publishedTracksRef.current.screen
      ) {
        try {
          await publishScreenTrackIntoSfu(track, liveSessionIdRef.current, cfSessionIdRef.current);
        } catch {
          // If SFU session closed mid-publish, keep screen stream armed & trigger clean recovery
          if (isActivelyWritingRef.current && !connectingRef.current) {
            await cleanupVideoRoom(false, true);
            if (isActivelyWritingRef.current) connectVideoInvigilation();
          }
        }
      }

      return { granted: true, supported: true };
    } catch (err) {
      clearPreAuthorizedScreenShare();
      const normalized = normalizeScreenShareError(err);
      if (normalized.status === 'UNAVAILABLE' && screenShareCapability.monitoringPlatform === 'MOBILE_BROWSER') {
        setScreenShareCapability((prev) => ({
          ...prev,
          supported: false,
          reasonCode: 'MOBILE_BROWSER_RUNTIME_UNSUPPORTED',
          reason: normalized.message,
          browserInfo: { ...prev.browserInfo, screenShareSupported: false, reason: 'MOBILE_BROWSER_RUNTIME_UNSUPPORTED' }
        }));
        updateScreenShareState('UNAVAILABLE');
        setScreenShareError('');
        return { granted: false, supported: false, error: normalized };
      }
      updateScreenShareState(normalized.status);
      setScreenShareError(normalized.message);
      if (token && liveSessionIdRef.current) {
        reportScreenShareEvent(token, {
          liveSessionId: liveSessionIdRef.current,
          status: normalized.status,
          permissionStatus: normalized.permissionStatus,
          stopReason: normalized.stopReason,
          deviceInfo: screenShareCapability.deviceInfo,
          browserInfo: screenShareCapability.browserInfo,
          dedupeKey: `ss-err:${Date.now()}`
        }).catch(() => {});
      }
      return { granted: false, supported: true, error: normalized };
    } finally {
      setScreenShareBusy(false);
    }
  }, [
    screenShareBusy,
    screenShareCapability,
    token,
    clearPreAuthorizedScreenShare,
    updateScreenShareState,
    publishScreenTrackIntoSfu
  ]);

  const handleStartScreenShare = useCallback(async () => {
    if (screenShareBusy) return;
    if (!screenShareCapability.supported) {
      updateScreenShareState('UNAVAILABLE');
      setScreenShareError(screenShareCapability.reason);
      return;
    }
    if (screenShareCapability.monitoringPlatform === 'ANDROID_APP') {
      setScreenShareBusy(true);
      setScreenShareError('');
      try {
        const res = await requestAndroidScreenCapture({ liveSessionId: liveSessionIdRef.current });
        updateScreenShareState(res.granted ? 'ACTIVE' : 'DENIED');
        if (!res.granted) {
          setScreenShareError('Android screen capture permission (MediaProjection) was denied.');
        }
      } catch {
        updateScreenShareState('ERROR');
        setScreenShareError('Unable to initiate Android native screen capture.');
      } finally {
        setScreenShareBusy(false);
      }
      return;
    }
    if (!pcRef.current || !cfSessionIdRef.current) {
      setScreenShareError('Waiting for live invigilation SFU connection. Please retry in a moment.');
      return;
    }
    await requestScreenSharePermission({ force: true });
  }, [screenShareBusy, screenShareCapability, requestScreenSharePermission, updateScreenShareState]);

  // Subscribe to native Android MediaProjection bridge callbacks when hosted in the Android shell
  useEffect(() => {
    if (screenShareCapability.monitoringPlatform !== 'ANDROID_APP') return undefined;
    return subscribeAndroidProjectionEvents((detail) => {
      const next = String(detail?.status || '').toUpperCase();
      if (next === 'ACTIVE') {
        setScreenSharePreGranted(true);
        updateScreenShareState('ACTIVE');
        setScreenShareError('');
      } else if (next === 'DENIED' || next === 'STOPPED' || next === 'INTERRUPTED') {
        setScreenSharePreGranted(false);
        updateScreenShareState(next);
        if (detail?.message) setScreenShareError(String(detail.message));
      }
      if (token && liveSessionIdRef.current && next) {
        reportScreenShareEvent(token, {
          liveSessionId: liveSessionIdRef.current,
          status: next,
          permissionStatus: next === 'ACTIVE' ? 'GRANTED' : next === 'DENIED' ? 'DENIED' : 'PROMPT',
          stopReason: detail?.reason || 'android_mediaprojection_event',
          monitoringPlatform: 'ANDROID_APP',
          capabilities: screenShareCapability.capabilities,
          deviceInfo: screenShareCapability.deviceInfo,
          browserInfo: screenShareCapability.browserInfo
        }).catch(() => {});
      }
    });
  }, [screenShareCapability, token, updateScreenShareState]);

  const handleStopScreenShare = useCallback(async () => {
    if (screenShareBusy) return;
    setScreenShareBusy(true);
    try {
      intentionalScreenStopRef.current = true;
      intentionalScreenStopReasonRef.current = 'student_stopped';
      if (screenShareCapability.monitoringPlatform === 'ANDROID_APP') {
        await stopAndroidScreenCapture();
      }
      const pub = publishedTracksRef.current.screen;
      if (pub) {
        try { await pub.sender?.replaceTrack(null); } catch {}
        try { pub.transceiver?.stop?.(); } catch {}
      }
      if (token && liveSessionIdRef.current && cfSessionIdRef.current && pub?.mid) {
        await closeStudentSfuTracks(token, {
          liveSessionId: liveSessionIdRef.current,
          sessionId: cfSessionIdRef.current,
          kinds: ['screen'],
          mids: [pub.mid],
          force: true,
          stopReason: 'student_stopped'
        }).catch(() => {});
      }
      clearPreAuthorizedScreenShare();
      updateScreenShareState('STOPPED');
      setScreenShareError('');
    } catch {
      clearPreAuthorizedScreenShare();
      updateScreenShareState('STOPPED');
    } finally {
      setScreenShareBusy(false);
    }
  }, [screenShareBusy, screenShareCapability.monitoringPlatform, token, clearPreAuthorizedScreenShare, updateScreenShareState]);

  const totalAdminMessages = messages.filter((m) => m.sender_role === 'ADMIN').length;
  const unreadCount = Math.max(0, totalAdminMessages - lastViewedCount);

  return (
    <LiveInvigilationContext.Provider
      value={{
        enabled,
        configLoaded,
        configured,
        sfuProvider,
        connectionStatus,
        cameraStatus,
        microphoneStatus,
        monitoringPlatform: screenShareCapability.monitoringPlatform,
        browserCapabilities: screenShareCapability.capabilities,
        screenShareStatus,
        screenSharePreGranted,
        screenShareSupported: screenShareCapability.supported,
        screenShareCapability,
        screenShareError,
        screenShareBusy,
        connectionQuality,
        requestScreenSharePermission,
        clearPreAuthorizedScreenShare,
        startScreenShare: handleStartScreenShare,
        stopScreenShare: handleStopScreenShare,
        liveSessionId,
        conversationExists,
        messages,
        activeCall
      }}
    >
      {children}
      <LiveInvigilationOverlay
        visible={Boolean(enabled && isAuthenticated && isOnExamRoute && !submitted && !examComplete)}
        privacyNotice={privacyNotice}
        privacyAccepted={privacyAccepted}
        onAcceptPrivacyNotice={handleAcceptPrivacyNotice}
        connectionStatus={connectionStatus}
        cameraStatus={cameraStatus}
        screenShareStatus={screenShareStatus}
        screenShareSupported={screenShareCapability.supported}
        screenShareReason={screenShareCapability.reason}
        screenShareError={screenShareError}
        screenShareBusy={screenShareBusy}
        connectionQuality={connectionQuality}
        onStartScreenShare={handleStartScreenShare}
        onStopScreenShare={handleStopScreenShare}
        onDismissScreenShareError={() => setScreenShareError('')}
        conversationExists={conversationExists}
        messages={messages}
        unreadCount={unreadCount}
        onMarkMessagesViewed={handleMarkMessagesViewed}
        onSendReply={handleSendReply}
        sendingReply={sendingReply}
        replyError={replyError}
        activeCall={activeCall}
        callActionBusy={callActionBusy}
        callError={callError}
        onAcceptCall={handleAcceptCall}
        onDeclineCall={handleDeclineCall}
        onEndCall={handleEndCall}
        audioContainerRef={audioContainerRef}
        onRetryVideo={handleRetryVideo}
      />
    </LiveInvigilationContext.Provider>
  );
}
