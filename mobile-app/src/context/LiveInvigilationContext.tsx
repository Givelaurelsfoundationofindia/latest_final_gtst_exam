import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Alert, Platform, AppState, type AppStateStatus } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { AuthContext } from './AuthContext';
import { SystemCheckContext } from './SystemCheckContext';
import { ExamContext } from './ExamContext';
import {
  acceptInvigilationAudioCall,
  declineInvigilationAudioCall,
  endInvigilationAudioCall,
  fetchLiveInvigilationConfig,
  fetchStudentInvigilationInbox,
  joinLiveInvigilationSession,
  leaveLiveInvigilationSession,
  replyToInvigilationMessage,
  reportScreenShareEvent,
  requestStudentVideoToken,
  updateLiveInvigilationStatus,
} from '../services/liveInvigilationService';
import {
  getMobileScreenShareCapability,
  isLiveKitNativeAvailable,
  mapConnectionQualityValue,
  type MobileCapabilityReport,
} from '../utils/screenShareSupport';
import { generateUuid } from '../utils/proctoringQueue';
import { readPrivacyAccepted, writePrivacyAccepted } from '../store/storage';
import { LiveInvigilationOverlay } from '../components/invigilation/LiveInvigilationOverlay';
import type { InvigilationCall, InvigilationMessage, PrivacyNotice } from '../types';

const TRACK_SOURCE_CAMERA = 'camera';
const TRACK_SOURCE_SCREEN_SHARE = 'screen_share';
const TRACK_SOURCE_MICROPHONE = 'microphone';

let cachedLiveKit: {
  Room?: any;
  RoomEvent?: any;
  Track?: any;
  AudioSession?: any;
} | null = null;

function loadLiveKit(): {
  Room?: any;
  RoomEvent?: any;
  Track?: any;
  AudioSession?: any;
} {
  if (cachedLiveKit) {
    return cachedLiveKit;
  }
  if (!isLiveKitNativeAvailable()) {
    return {};
  }
  try {
    const rn = require('@livekit/react-native');
    if (typeof rn?.registerGlobals === 'function') {
      rn.registerGlobals();
    }
    const client = require('livekit-client');
    cachedLiveKit = {
      Room: client.Room,
      RoomEvent: client.RoomEvent,
      Track: client.Track,
      AudioSession: rn.AudioSession,
    };
    return cachedLiveKit;
  } catch (err) {
    console.warn('[LiveInvigilation] loadLiveKit error:', err);
    return {};
  }
}

export const LiveInvigilationContext = createContext<any>({
  enabled: false,
  configLoaded: false,
  configured: false,
  connectionStatus: 'DISCONNECTED',
  cameraStatus: 'UNKNOWN',
  microphoneStatus: 'UNKNOWN',
  monitoringPlatform: Platform.OS === 'android' ? 'ANDROID_APP' : 'MOBILE_BROWSER',
  screenShareSupported: false,
  screenSharePreGranted: false,
  localCameraTrackRef: null,
});

export const LiveInvigilationProvider: React.FC<{
  children: React.ReactNode;
  currentRouteName: string;
}> = ({ children, currentRouteName }) => {
  const { token, isAuthenticated } = useContext(AuthContext);
  const { camera, microphone, examSettings, setLiveKitOwnsCamera, setPermissionPromptActive } =
    useContext(SystemCheckContext);
  const { sessionId, submitted, examComplete, waitingForStart } = useContext(ExamContext);

  const [enabled, setEnabled] = useState(false);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [configured, setConfigured] = useState(false);
  const [privacyNotice, setPrivacyNotice] = useState<PrivacyNotice | null>(null);
  const [privacyAccepted, setPrivacyAccepted] = useState(false);

  const [connectionStatus, setConnectionStatus] = useState('DISCONNECTED');
  const [cameraStatus, setCameraStatus] = useState('UNKNOWN');
  const [liveSessionId, setLiveSessionId] = useState<string | null>(null);
  const [localCameraTrackRef, setLocalCameraTrackRef] = useState<any>(null);

  const [capability, setCapability] = useState<MobileCapabilityReport>(() =>
    getMobileScreenShareCapability()
  );
  const [screenSharePreGranted, setScreenSharePreGranted] = useState(false);
  const [screenShareStatus, setScreenShareStatus] = useState(
    capability.supported ? 'INACTIVE' : 'UNAVAILABLE'
  );
  const [screenShareError, setScreenShareError] = useState(
    capability.supported ? '' : capability.reason
  );
  const [screenShareBusy, setScreenShareBusy] = useState(false);
  const [connectionQuality, setConnectionQuality] = useState('UNKNOWN');

  const [conversationExists, setConversationExists] = useState(false);
  const [messages, setMessages] = useState<InvigilationMessage[]>([]);
  const [lastViewedCount, setLastViewedCount] = useState(0);
  const [sendingReply, setSendingReply] = useState(false);
  const [replyError, setReplyError] = useState('');

  const [activeCall, setActiveCall] = useState<InvigilationCall | null>(null);
  const [callActionBusy, setCallActionBusy] = useState(false);
  const [callError, setCallError] = useState('');

  const videoRoomRef = useRef<any>(null);
  const audioRoomRef = useRef<any>(null);
  const connectingRef = useRef(false);
  const liveSessionIdRef = useRef<string | null>(null);
  const connectionStatusRef = useRef('DISCONNECTED');
  const cameraStatusRef = useRef('UNKNOWN');
  const screenShareStatusRef = useRef(capability.supported ? 'INACTIVE' : 'UNAVAILABLE');
  const screenSharePreGrantedRef = useRef(false);
  screenSharePreGrantedRef.current = screenSharePreGranted;
  const privacyAcceptedRef = useRef(privacyAccepted);
  privacyAcceptedRef.current = privacyAccepted;
  const connectedCallIdRef = useRef<string | null>(null);
  const intentionalScreenStopRef = useRef(false);
  const lastFramesSentRef = useRef<number>(-1);
  const stallCountRef = useRef<number>(0);
  const lastRecoveryAtRef = useRef<number>(0);

  const microphoneStatus = !microphone
    ? 'UNKNOWN'
    : microphone.error
      ? microphone.error.toLowerCase().includes('denied') ||
        microphone.error.toLowerCase().includes('permission')
        ? 'DENIED'
        : 'UNAVAILABLE'
      : microphone.ready
        ? microphone.activity === 'no-signal'
          ? 'NO_SIGNAL'
          : microphone.muted
            ? 'MUTED'
            : 'ACTIVE'
        : 'UNKNOWN';
  const microphoneStatusRef = useRef(microphoneStatus);
  microphoneStatusRef.current = microphoneStatus;

  const isOnExamRoute =
    currentRouteName === 'Exam' || currentRouteName === 'ExamProctoringRules';
  const isActivelyWriting = Boolean(
    enabled &&
      isAuthenticated &&
      token &&
      currentRouteName === 'Exam' &&
      sessionId &&
      !submitted &&
      !examComplete &&
      !waitingForStart
  );

  useEffect(() => {
    void readPrivacyAccepted().then((accepted) => setPrivacyAccepted(accepted));
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!isAuthenticated || !token) {
      setEnabled(false);
      setConfigLoaded(true);
      return undefined;
    }
    setConfigLoaded(false);
    fetchLiveInvigilationConfig()
      .then((res) => {
        if (cancelled) return;
        setEnabled(Boolean(res?.enabled));
        setConfigured(Boolean(res?.configured));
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

  const updateConnectionState = useCallback((next: string) => {
    connectionStatusRef.current = next;
    setConnectionStatus(next);
  }, []);

  const updateCameraState = useCallback((next: string) => {
    cameraStatusRef.current = next;
    setCameraStatus(next);
  }, []);

  const updateScreenShareState = useCallback((next: string) => {
    screenShareStatusRef.current = next;
    setScreenShareStatus(next);
  }, []);

  const cleanupAudioCallRoom = useCallback(async () => {
    const { AudioSession } = loadLiveKit();
    if (audioRoomRef.current) {
      try {
        await audioRoomRef.current.localParticipant?.setMicrophoneEnabled(false);
      } catch {
        // Ignore
      }
      try {
        audioRoomRef.current.disconnect();
      } catch {
        // Ignore
      }
      audioRoomRef.current = null;
    }
    if (AudioSession) {
      try {
        await AudioSession.stopAudioSession();
      } catch {
        // Ignore
      }
    }
    connectedCallIdRef.current = null;
  }, []);

  const cleanupVideoRoom = useCallback(
    async (notifyBackend = false) => {
      if (!isActivelyWriting) {
        setLiveKitOwnsCamera(false);
      }
      setLocalCameraTrackRef(null);
      if (videoRoomRef.current) {
        if (['ACTIVE', 'INTERRUPTED'].includes(screenShareStatusRef.current)) {
          intentionalScreenStopRef.current = true;
          try {
            await videoRoomRef.current.localParticipant?.setScreenShareEnabled(false);
          } catch {
            // Ignore
          }
        }
        try {
          await videoRoomRef.current.localParticipant?.setCameraEnabled(false);
        } catch {
          // Ignore
        }
        try {
          videoRoomRef.current.disconnect();
        } catch {
          // Ignore
        }
        videoRoomRef.current = null;
      }
      intentionalScreenStopRef.current = false;
      if (!screenSharePreGrantedRef.current) {
        updateScreenShareState(capability.supported ? 'INACTIVE' : 'UNAVAILABLE');
      }
      if (notifyBackend && token && liveSessionIdRef.current) {
        await leaveLiveInvigilationSession(token, {
          liveSessionId: liveSessionIdRef.current,
          dedupeKey: `leave:${liveSessionIdRef.current}:${Date.now()}`,
        }).catch(() => {});
      }
      liveSessionIdRef.current = null;
      setLiveSessionId(null);
      updateConnectionState('DISCONNECTED');
    },
    [token, capability.supported, setLiveKitOwnsCamera, updateConnectionState, updateScreenShareState]
  );

  useEffect(() => {
    const inFlow = ['SystemCheck', 'ExamProctoringRules', 'Exam', 'Summary'].includes(
      currentRouteName
    );
    if (!isAuthenticated || submitted || examComplete || !inFlow) {
      setScreenSharePreGranted(false);
    }
  }, [isAuthenticated, submitted, examComplete, currentRouteName]);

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
        void cleanupAudioCallRoom();
      }
    } catch {
      // Never disrupt exam on polling errors.
    }
  }, [enabled, token, isActivelyWriting, cleanupAudioCallRoom]);

  const connectVideoInvigilation = useCallback(async () => {
    if (
      !isActivelyWriting ||
      !token ||
      connectingRef.current ||
      videoRoomRef.current ||
      liveSessionIdRef.current
    ) {
      return;
    }

    connectingRef.current = true;
    updateConnectionState('CONNECTING');

    const { Room, RoomEvent, Track } = loadLiveKit();
    const nativeLkReady = Boolean(Room && isLiveKitNativeAvailable());

    if (!configured) {
      updateConnectionState('DISCONNECTED');
      connectingRef.current = false;
      return;
    }

    if (!nativeLkReady) {
      // Expo Go or builds without native WebRTC: keep live_proctoring_sessions updated
      // with real camera, microphone, screen-share capability, and connection status.
      try {
        const camActive = Boolean(camera.ready);
        const camStatus = !examSettings.cameraRequired
          ? 'UNKNOWN'
          : camActive
            ? 'ACTIVE'
            : camera.error
              ? 'ERROR'
              : 'DISABLED';
        updateCameraState(camStatus);
        updateScreenShareState('UNAVAILABLE');
        const issued = await requestStudentVideoToken(token, {
          privacyNoticeAccepted: privacyAcceptedRef.current,
          cameraPermission: camera.permissionGranted ? 'GRANTED' : 'PROMPT',
          microphonePermission:
            microphoneStatusRef.current === 'DENIED'
              ? 'DENIED'
              : microphoneStatusRef.current === 'UNKNOWN'
                ? 'PROMPT'
                : 'GRANTED',
          microphoneStatus: microphoneStatusRef.current,
          screenSharePermission: 'UNAVAILABLE',
          monitoringPlatform: capability.monitoringPlatform,
          capabilities: capability.capabilities,
          deviceInfo: capability.deviceInfo,
          browserInfo: capability.browserInfo,
        });
        liveSessionIdRef.current = issued.liveSessionId;
        setLiveSessionId(issued.liveSessionId);
        if (issued.privacyNotice) setPrivacyNotice(issued.privacyNotice);
        await joinLiveInvigilationSession(token, {
          liveSessionId: issued.liveSessionId,
          cameraStatus: camStatus,
          cameraPermission: camera.permissionGranted ? 'GRANTED' : 'PROMPT',
          microphoneStatus: microphoneStatusRef.current,
          monitoringPlatform: capability.monitoringPlatform,
          capabilities: capability.capabilities,
          dedupeKey: `join-status:${issued.liveSessionId}:${Date.now()}`,
        });
        updateConnectionState('CONNECTED');
      } catch {
        updateConnectionState('DISCONNECTED');
      } finally {
        connectingRef.current = false;
      }
      return;
    }

    try {
      const issued = await requestStudentVideoToken(token, {
        privacyNoticeAccepted: privacyAcceptedRef.current,
        cameraPermission: camera.permissionGranted ? 'GRANTED' : 'PROMPT',
        microphonePermission:
          microphoneStatusRef.current === 'DENIED'
            ? 'DENIED'
            : microphoneStatusRef.current === 'UNKNOWN'
              ? 'PROMPT'
              : 'GRANTED',
        microphoneStatus: microphoneStatusRef.current,
        screenSharePermission: screenSharePreGrantedRef.current
          ? 'GRANTED'
          : capability.supported
            ? 'PROMPT'
            : 'UNAVAILABLE',
        monitoringPlatform: capability.monitoringPlatform,
        capabilities: capability.capabilities,
        deviceInfo: capability.deviceInfo,
        browserInfo: capability.browserInfo,
      });

      liveSessionIdRef.current = issued.liveSessionId;
      setLiveSessionId(issued.liveSessionId);
      if (issued.privacyNotice) setPrivacyNotice(issued.privacyNotice);

      if (!capability.supported) {
        updateScreenShareState('UNAVAILABLE');
        reportScreenShareEvent(token, {
          liveSessionId: issued.liveSessionId,
          status: 'UNAVAILABLE',
          permissionStatus: 'UNAVAILABLE',
          stopReason: capability.reasonCode,
          monitoringPlatform: capability.monitoringPlatform,
          capabilities: capability.capabilities,
          deviceInfo: capability.deviceInfo,
          browserInfo: capability.browserInfo,
          dedupeKey: `ss-unavail:${issued.liveSessionId}`,
        }).catch(() => {});
      }

      // Hand off hardware camera to LiveKit cleanly to avoid dual-camera lock on Android.
      if (examSettings.cameraRequired) {
        setLiveKitOwnsCamera(true);
      }

      const room = new Room({ adaptiveStream: true, dynacast: true });

      room.on(RoomEvent.Reconnecting, () => {
        updateConnectionState('RECONNECTING');
        const wasSharing = screenShareStatusRef.current === 'ACTIVE';
        if (wasSharing) updateScreenShareState('INTERRUPTED');
        updateLiveInvigilationStatus(token, {
          liveSessionId: issued.liveSessionId,
          connectionStatus: 'RECONNECTING',
          cameraStatus: cameraStatusRef.current,
          ...(wasSharing ? { screenShareStatus: 'INTERRUPTED', stopReason: 'network_reconnecting' } : {}),
        }).catch(() => {});
      });

      room.on(RoomEvent.Reconnected, () => {
        updateConnectionState('CONNECTED');
        const activeSharePub = room.localParticipant?.getTrackPublication?.(TRACK_SOURCE_SCREEN_SHARE);
        const stillSharing = Boolean(activeSharePub?.track && !activeSharePub.isMuted);
        let nextShareStatus: string | undefined;
        if (screenShareStatusRef.current === 'INTERRUPTED') {
          nextShareStatus = stillSharing ? 'ACTIVE' : 'STOPPED';
          updateScreenShareState(nextShareStatus);
        }
        updateLiveInvigilationStatus(token, {
          liveSessionId: issued.liveSessionId,
          connectionStatus: 'CONNECTED',
          cameraStatus: cameraStatusRef.current,
          ...(nextShareStatus
            ? {
                screenShareStatus: nextShareStatus,
                stopReason: nextShareStatus === 'ACTIVE' ? 'network_recovered' : 'lost_during_reconnect',
              }
            : {}),
          dedupeKey: `reconn:${Date.now()}`,
        }).catch(() => {});
      });

      room.on(RoomEvent.ConnectionQualityChanged, (quality: unknown, participant: any) => {
        if (!participant?.isLocal) return;
        const mapped = mapConnectionQualityValue(quality);
        setConnectionQuality(mapped);
        updateLiveInvigilationStatus(token, {
          liveSessionId: issued.liveSessionId,
          connectionQuality: mapped,
        }).catch(() => {});
      });

      room.on(RoomEvent.LocalTrackPublished, (publication: any) => {
        const src = publication?.source;
        if (src === 'camera' || (Track?.Source?.Camera && src === Track.Source.Camera)) {
          updateCameraState('ACTIVE');
          setLocalCameraTrackRef({
            participant: room.localParticipant,
            publication,
            source: TRACK_SOURCE_CAMERA,
          });
        }
        if (src === 'screen_share' || (Track?.Source?.ScreenShare && src === Track.Source.ScreenShare)) {
          updateScreenShareState('ACTIVE');
          setScreenShareError('');
          reportScreenShareEvent(token, {
            liveSessionId: issued.liveSessionId,
            status: 'ACTIVE',
            permissionStatus: 'GRANTED',
            monitoringPlatform: capability.monitoringPlatform,
            deviceInfo: capability.deviceInfo,
            browserInfo: capability.browserInfo,
            dedupeKey: `ss-pub:${publication?.trackSid || Date.now()}`,
          }).catch(() => {});
        }
      });

      room.on(RoomEvent.LocalTrackUnpublished, (publication: any) => {
        const src = publication?.source;
        if (src === 'camera' || (Track?.Source?.Camera && src === Track.Source.Camera)) {
          setLocalCameraTrackRef(null);
          updateCameraState('ERROR');
        }
        if (src === 'screen_share' || (Track?.Source?.ScreenShare && src === Track.Source.ScreenShare)) {
          const reason = intentionalScreenStopRef.current ? 'student_stopped' : 'android_system_stopped';
          intentionalScreenStopRef.current = false;
          setScreenSharePreGranted(false);
          updateScreenShareState('STOPPED');
          reportScreenShareEvent(token, {
            liveSessionId: issued.liveSessionId,
            status: 'STOPPED',
            stopReason: reason,
            dedupeKey: `ss-unpub:${publication.trackSid || Date.now()}`,
          }).catch(() => {});
        }
      });

      room.on(RoomEvent.TrackMuted, (publication: any, participant: any) => {
        const src = publication?.source;
        if (participant?.isLocal && (src === 'camera' || (Track?.Source?.Camera && src === Track.Source.Camera))) {
          updateCameraState('ERROR');
        }
      });

      room.on(RoomEvent.TrackUnmuted, (publication: any, participant: any) => {
        const src = publication?.source;
        if (participant?.isLocal && (src === 'camera' || (Track?.Source?.Camera && src === Track.Source.Camera))) {
          updateCameraState('ACTIVE');
        }
      });

      room.on(RoomEvent.DataReceived, () => {
        void syncInbox();
      });

      await room.connect(issued.url, issued.token, {
        autoSubscribe: false,
        maxRetries: 2,
        websocketTimeout: 5000,
      });

      room.on(RoomEvent.Disconnected, () => {
        updateConnectionState('DISCONNECTED');
        const wasSharing = screenShareStatusRef.current === 'ACTIVE';
        if (wasSharing) updateScreenShareState('INTERRUPTED');
        if (token && liveSessionIdRef.current) {
          updateLiveInvigilationStatus(token, {
            liveSessionId: liveSessionIdRef.current,
            connectionStatus: 'DISCONNECTED',
            cameraStatus: cameraStatusRef.current,
            ...(wasSharing ? { screenShareStatus: 'INTERRUPTED', stopReason: 'room_disconnected' } : {}),
            dedupeKey: `disc:${Date.now()}`,
          }).catch(() => {});
        }
      });

      videoRoomRef.current = room;

      if (examSettings.cameraRequired) {
        let camActive = false;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            // Give native Android Camera2 HAL time to release any previous hardware lock
            await new Promise((r) => setTimeout(r, attempt === 1 ? 600 : 1200));
            await room.localParticipant.setCameraEnabled(true, {
              facingMode: 'user',
            });
            updateCameraState('ACTIVE');
            camActive = true;
            console.log('[LiveInvigilation] Camera successfully enabled and published');
            break;
          } catch (camErr: any) {
            console.warn(
              `[LiveInvigilation] Camera enable attempt ${attempt} failed:`,
              camErr?.message || camErr
            );
            if (attempt === 1) {
              await new Promise((r) => setTimeout(r, 800));
            }
          }
        }
        if (!camActive) {
          updateCameraState('ERROR');
        }
      }

      if (capability.supported && screenSharePreGrantedRef.current) {
        try {
          setPermissionPromptActive(true);
          const ok = await room.localParticipant.setScreenShareEnabled(true);
          if (ok) {
            updateScreenShareState('ACTIVE');
          } else {
            setScreenSharePreGranted(false);
            updateScreenShareState('DENIED');
          }
        } catch {
          setScreenSharePreGranted(false);
          updateScreenShareState('DENIED');
          setScreenShareError('Android screen capture permission was denied. Tap Share Screen to retry.');
        } finally {
          setTimeout(() => {
            setPermissionPromptActive(false);
          }, 3000);
        }
      }

      await joinLiveInvigilationSession(token, {
        liveSessionId: issued.liveSessionId,
        cameraStatus: cameraStatusRef.current === 'ACTIVE' ? 'ACTIVE' : 'ERROR',
        cameraPermission: camera.permissionGranted ? 'GRANTED' : 'PROMPT',
        microphoneStatus: microphoneStatusRef.current,
        monitoringPlatform: capability.monitoringPlatform,
        capabilities: capability.capabilities,
        dedupeKey: `join:${issued.liveSessionId}:${Date.now()}`,
      });
      updateConnectionState('CONNECTED');
    } catch (err) {
      console.error('[LiveInvigilation] connectVideoInvigilation failed:', err);
      updateConnectionState('FAILED');
      if (!isLiveKitNativeAvailable()) {
        setLiveKitOwnsCamera(false);
      }
      liveSessionIdRef.current = null;
      setLiveSessionId(null);
    } finally {
      connectingRef.current = false;
    }
  }, [
    isActivelyWriting,
    token,
    configured,
    capability,
    camera.permissionGranted,
    examSettings.cameraRequired,
    setLiveKitOwnsCamera,
    setPermissionPromptActive,
    updateConnectionState,
    updateCameraState,
    updateScreenShareState,
    syncInbox,
  ]);

  useEffect(() => {
    if (isActivelyWriting) {
      void connectVideoInvigilation();
    } else {
      void cleanupVideoRoom(true);
      void cleanupAudioCallRoom();
    }
    return () => {
      if (!isActivelyWriting) {
        void cleanupVideoRoom(false);
        void cleanupAudioCallRoom();
      }
    };
  }, [isActivelyWriting]);

  useEffect(() => {
    if (!isActivelyWriting || !token) return undefined;
    void syncInbox();
    const inboxTimer = setInterval(() => void syncInbox(), 4000);
    const heartbeatTimer = setInterval(() => {
      if (!liveSessionIdRef.current) return;
      // Enhanced Camera Watchdog:
      if (examSettings.cameraRequired && videoRoomRef.current) {
        try {
          const camPub = videoRoomRef.current.localParticipant?.getTrackPublication(TRACK_SOURCE_CAMERA);
          if (camPub) {
            // Check 1: Muted state recovery
            if (camPub.isMuted || camPub.track?.isMuted) {
              console.warn('[LiveInvigilation] Watchdog: camera track is muted, attempting un-mute');
              camPub.unmute?.().catch?.(() => {});
            }

            // Check 2: Native WebRTC Frame progress monitoring
            const sender = camPub.track?.sender;
            if (sender && typeof sender.getStats === 'function') {
              sender.getStats().then((report: any) => {
                let currentFrames = -1;
                if (report && typeof report.forEach === 'function') {
                  report.forEach((stat: any) => {
                    if (stat.type === 'outbound-rtp' && (stat.kind === 'video' || stat.mediaType === 'video')) {
                      currentFrames = stat.framesSent ?? stat.framesEncoded ?? -1;
                    }
                  });
                }
                if (currentFrames >= 0) {
                  if (lastFramesSentRef.current >= 0 && currentFrames === lastFramesSentRef.current) {
                    stallCountRef.current += 1;
                    if (stallCountRef.current >= 2) {
                      console.warn('[LiveInvigilation] Watchdog: camera frozen (0 frame progress in 30s)');
                      updateCameraState('ERROR');
                      // Bounded recovery: at most once every 45 seconds
                      const now = Date.now();
                      if (now - lastRecoveryAtRef.current > 45000) {
                        lastRecoveryAtRef.current = now;
                        stallCountRef.current = 0;
                        if (typeof camPub.track?.restartTrack === 'function') {
                          camPub.track.restartTrack().catch?.(() => {});
                        }
                      }
                    }
                  } else {
                    // Frame counter advancing normally
                    stallCountRef.current = 0;
                    if (cameraStatusRef.current !== 'ACTIVE') {
                      updateCameraState('ACTIVE');
                    }
                  }
                  lastFramesSentRef.current = currentFrames;
                }
              }).catch?.(() => {});
            }
          }
        } catch (watchdogErr) {
          console.warn('[LiveInvigilation] Watchdog inspection error:', watchdogErr);
        }
      }
      updateLiveInvigilationStatus(token, {
        liveSessionId: liveSessionIdRef.current,
        connectionStatus: connectionStatusRef.current,
        cameraStatus: !isLiveKitNativeAvailable()
          ? (examSettings.cameraRequired ? (camera.ready ? 'ACTIVE' : camera.error ? 'ERROR' : 'DISABLED') : 'UNKNOWN')
          : cameraStatusRef.current,
        microphoneStatus: microphoneStatusRef.current,
        screenShareStatus: screenShareStatusRef.current,
        monitoringPlatform: capability.monitoringPlatform,
        capabilities: capability.capabilities,
      }).catch(() => {});
    }, 15000);
    return () => {
      clearInterval(inboxTimer);
      clearInterval(heartbeatTimer);
    };
  }, [isActivelyWriting, token, syncInbox, capability]);

  useEffect(() => {
    if (!isActivelyWriting) return undefined;
    const unsub = NetInfo.addEventListener((state) => {
      if (state.isConnected && connectionStatusRef.current !== 'CONNECTED') {
        void connectVideoInvigilation();
      }
    });
    return () => unsub();
  }, [isActivelyWriting, connectVideoInvigilation]);

  useEffect(() => {
    if (!isActivelyWriting) return undefined;
    const sub = AppState.addEventListener('change', (nextState: AppStateStatus) => {
      if (nextState === 'active') {
        // App returned to foreground: verify room and camera health safely
        try {
          if (examSettings.cameraRequired && videoRoomRef.current?.state === 'connected') {
            const camPub = videoRoomRef.current.localParticipant?.getTrackPublication(TRACK_SOURCE_CAMERA);
            if (camPub) {
              if (camPub.isMuted || camPub.track?.isMuted) {
                camPub.unmute?.().catch?.(() => {});
              }
            } else {
              // Camera track missing after background transition: re-enable front camera safely
              videoRoomRef.current.localParticipant?.setCameraEnabled(true, {
                facingMode: 'user',
                resolution: { width: 960, height: 540, frameRate: 24 },
              }, {
                simulcast: true,
                videoEncoding: { maxBitrate: 600_000, maxFramerate: 24 },
              }).then(() => updateCameraState('ACTIVE')).catch?.(() => updateCameraState('ERROR'));
            }
          }
        } catch (appStateErr) {
          console.warn('[LiveInvigilation] AppState foreground handler error:', appStateErr);
        }
      }
    });
    return () => sub.remove();
  }, [isActivelyWriting, examSettings.cameraRequired]);

  const handleAcceptPrivacyNotice = useCallback(() => {
    setPrivacyAccepted(true);
    void writePrivacyAccepted(true);
    if (token && liveSessionIdRef.current) {
      updateLiveInvigilationStatus(token, {
        liveSessionId: liveSessionIdRef.current,
        connectionStatus: connectionStatusRef.current,
        cameraStatus: cameraStatusRef.current,
        cameraPermission: cameraStatusRef.current === 'ACTIVE' ? 'GRANTED' : 'PROMPT',
      }).catch(() => {});
    }
  }, [token]);

  const handleStartScreenShare = useCallback(async () => {
    if (screenShareBusy) return;
    if (!capability.supported) {
      updateScreenShareState('UNAVAILABLE');
      setScreenShareError(capability.reason);
      return;
    }
    const room = videoRoomRef.current;
    if (!room?.localParticipant) {
      setScreenShareError('Waiting for live invigilation room connection. Please retry in a moment.');
      return;
    }
    setScreenShareBusy(true);
    setScreenShareError('');
    setPermissionPromptActive(true);
    try {
      const ok = await room.localParticipant.setScreenShareEnabled(true);
      if (ok) {
        setScreenSharePreGranted(true);
        updateScreenShareState('ACTIVE');
      } else {
        updateScreenShareState('DENIED');
        setScreenShareError('Screen capture permission was denied or cancelled.');
      }
    } catch (err: any) {
      console.warn('[LiveInvigilation] setScreenShareEnabled error:', err);
      updateScreenShareState('DENIED');
      setScreenShareError('Unable to start Android screen capture. Please try again.');
    } finally {
      setTimeout(() => {
        setPermissionPromptActive(false);
      }, 3000);
      setScreenShareBusy(false);
    }
  }, [screenShareBusy, capability, setPermissionPromptActive, updateScreenShareState]);

  const handleStopScreenShare = useCallback(async () => {
    if (screenShareBusy) return;
    setScreenShareBusy(true);
    try {
      intentionalScreenStopRef.current = true;
      if (videoRoomRef.current?.localParticipant) {
        await videoRoomRef.current.localParticipant.setScreenShareEnabled(false);
      }
      setScreenSharePreGranted(false);
      updateScreenShareState('STOPPED');
    } catch {
      updateScreenShareState('STOPPED');
    } finally {
      setScreenShareBusy(false);
    }
  }, [screenShareBusy, updateScreenShareState]);

  const requestScreenSharePermission = useCallback(async () => {
    if (!capability.supported) {
      updateScreenShareState('UNAVAILABLE');
      setScreenShareError(capability.reason);
      return { granted: false, supported: false };
    }
    return new Promise<{ granted: boolean; supported: boolean }>((resolve) => {
      Alert.alert(
        'Allow Screen Sharing',
        'Android will ask for your explicit screen capture permission ("Entire screen") once your exam starts. Tap Continue to authorize screen sharing for this exam.',
        [
          {
            text: 'Cancel',
            style: 'cancel',
            onPress: () => {
              setScreenSharePreGranted(false);
              updateScreenShareState('DENIED');
              setScreenShareError('Screen sharing permission is required to continue.');
              resolve({ granted: false, supported: true });
            },
          },
          {
            text: 'Continue',
            onPress: () => {
              setScreenSharePreGranted(true);
              updateScreenShareState('ACTIVE');
              setScreenShareError('');
              resolve({ granted: true, supported: true });
            },
          },
        ]
      );
    });
  }, [capability, updateScreenShareState]);

  const handleSendReply = useCallback(
    async (messageText: string) => {
      if (!token || !conversationExists) return false;
      setSendingReply(true);
      setReplyError('');
      try {
        const res = await replyToInvigilationMessage(token, {
          messageText,
          clientMessageId: generateUuid(),
        });
        if (res?.message) {
          setMessages((prev) =>
            prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message]
          );
        }
        return true;
      } catch (err: any) {
        setReplyError(err?.message || 'Unable to send reply');
        return false;
      } finally {
        setSendingReply(false);
      }
    },
    [token, conversationExists]
  );

  const handleAcceptCall = useCallback(async () => {
    if (!token || !activeCall?.id || callActionBusy) return;
    setCallActionBusy(true);
    setCallError('');
    const { Room, RoomEvent, AudioSession } = loadLiveKit();
    try {
      const res = await acceptInvigilationAudioCall(token, activeCall.id);
      setActiveCall(res.call);
      await cleanupAudioCallRoom();
      if (Room && AudioSession && isLiveKitNativeAvailable()) {
        await AudioSession.startAudioSession();
        const audioRoom = new Room({ adaptiveStream: true });
        audioRoom.on(RoomEvent.Disconnected, () => {
          void cleanupAudioCallRoom();
        });
        await audioRoom.connect(res.audio.url, res.audio.token, {
          autoSubscribe: true,
          maxRetries: 2,
          websocketTimeout: 5000,
        });
        await audioRoom.localParticipant.setMicrophoneEnabled(true);
        audioRoomRef.current = audioRoom;
      }
      connectedCallIdRef.current = activeCall.id;
    } catch {
      setCallError('Unable to connect audio call.');
    } finally {
      setCallActionBusy(false);
    }
  }, [token, activeCall, callActionBusy, cleanupAudioCallRoom]);

  const handleDeclineCall = useCallback(async () => {
    if (!token || !activeCall?.id || callActionBusy) return;
    setCallActionBusy(true);
    try {
      await declineInvigilationAudioCall(token, activeCall.id, { microphonePermission: 'PROMPT' });
      await cleanupAudioCallRoom();
      setActiveCall(null);
    } catch (err: any) {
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
      // Always clean up local audio room
    } finally {
      await cleanupAudioCallRoom();
      setActiveCall(null);
      setCallActionBusy(false);
    }
  }, [token, activeCall, callActionBusy, cleanupAudioCallRoom]);

  const totalAdminMessages = messages.filter((m) => m.sender_role === 'ADMIN').length;
  const unreadCount = Math.max(0, totalAdminMessages - lastViewedCount);

  return (
    <LiveInvigilationContext.Provider
      value={{
        enabled,
        configLoaded,
        configured,
        connectionStatus,
        cameraStatus,
        microphoneStatus,
        monitoringPlatform: capability.monitoringPlatform,
        browserCapabilities: capability.capabilities,
        screenShareStatus,
        screenSharePreGranted,
        screenShareSupported: capability.supported,
        screenShareCapability: capability,
        screenShareError,
        screenShareBusy,
        connectionQuality,
        localCameraTrackRef,
        requestScreenSharePermission,
        startScreenShare: handleStartScreenShare,
        stopScreenShare: handleStopScreenShare,
        liveSessionId,
        conversationExists,
        messages,
        activeCall,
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
        screenShareSupported={capability.supported}
        screenShareReason={capability.reason}
        screenShareError={screenShareError}
        screenShareBusy={screenShareBusy}
        connectionQuality={connectionQuality}
        onStartScreenShare={handleStartScreenShare}
        onStopScreenShare={handleStopScreenShare}
        onDismissScreenShareError={() => setScreenShareError('')}
        conversationExists={conversationExists}
        messages={messages}
        unreadCount={unreadCount}
        onMarkMessagesViewed={() => setLastViewedCount(totalAdminMessages)}
        onSendReply={handleSendReply}
        sendingReply={sendingReply}
        replyError={replyError}
        activeCall={activeCall}
        callActionBusy={callActionBusy}
        callError={callError}
        onAcceptCall={handleAcceptCall}
        onDeclineCall={handleDeclineCall}
        onEndCall={handleEndCall}
        onRetryVideo={async () => {
          await cleanupVideoRoom(false);
          await connectVideoInvigilation();
        }}
      />
    </LiveInvigilationContext.Provider>
  );
};

export function useLiveInvigilation() {
  return useContext(LiveInvigilationContext);
}

