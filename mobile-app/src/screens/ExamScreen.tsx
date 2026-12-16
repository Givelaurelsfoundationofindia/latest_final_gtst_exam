import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AppState,
  type AppStateStatus,
  Image,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { CameraView } from 'expo-camera';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useAuth } from '../context/AuthContext';
import { useExam } from '../context/ExamContext';
import { useSystemCheck } from '../context/SystemCheckContext';
import { useMonitoring } from '../context/MonitoringContext';
import { useBranding } from '../context/BrandingContext';
import { useLiveInvigilation } from '../context/LiveInvigilationContext';
import { useFaceDetection } from '../hooks/useFaceDetection';
import { usePreventBackNavigation } from '../hooks/usePreventBackNavigation';
import { useExamRealtime } from '../hooks/useExamRealtime';
import { recordPresence } from '../services/examService';
import { monotonicNow } from '../utils/examClock';
import { isLiveKitNativeAvailable } from '../utils/screenShareSupport';
import { ExamWaitingRoom } from '../components/common/ExamWaitingRoom';
import { GTSTHeader } from '../components/common/GTSTHeader';
import { GTSTFooter } from '../components/common/GTSTFooter';
import { GTSTCard } from '../components/ui/GTSTCard';
import { GTSTButton } from '../components/ui/GTSTButton';
import { GTSTBadge } from '../components/ui/GTSTBadge';
import { GTSTModal } from '../components/ui/GTSTModal';
import { GTSTExamTimer } from '../components/ui/GTSTExamTimer';
import { GTSTQuestionCard } from '../components/ui/GTSTQuestionCard';
import { GTSTBottomNavigation } from '../components/ui/GTSTBottomNavigation';
import { COLORS, RADII, SPACING } from '../theme/tokens';
import type { NavigationQuestionItem, OptionLetter, RootStackParamList } from '../types';

type NavProp = NativeStackNavigationProp<RootStackParamList, 'Exam'>;

const NO_FACE_GRACE_MS = 1000;
const MULTIPLE_FACE_REPEAT_MS = 3000;
const MULTIPLE_FACE_UNRECORDED_RETRY_MS = 10000;
const MIC_NO_SIGNAL_REPORT_MS = 27000;
const FINAL_WARNING_SECONDS = 20;
const FOCUS_LOSS_COALESCE_MS = 3000;
const LETTERS: OptionLetter[] = ['A', 'B', 'C', 'D'];

const MIC_ACTIVITY_LABEL: Record<string, string> = {
  speech: '✓ Active · Voice detected',
  noise: '✓ Active · Background noise',
  silence: '✓ Active · Quiet',
};

const VIOLATION_DETAILS: Record<string, { title: string; reason: string }> = {
  CAMERA_DISABLED: {
    title: 'Camera Blocked',
    reason:
      'Your camera was blocked, turned off or disconnected. Keep your camera on for the entire examination.',
  },
  MULTIPLE_FACE: {
    title: 'Multiple Faces Detected',
    reason:
      'More than one face was detected in the camera frame. Only you may be visible during the examination.',
  },
  NO_FACE: {
    title: 'No Face Detected',
    reason:
      'Your face was not visible in the camera frame. Stay in front of the camera at all times.',
  },
  MICROPHONE_DISABLED: {
    title: 'Microphone Muted',
    reason:
      'Your microphone was muted, disabled or disconnected. Keep your microphone on for the entire examination.',
  },
  RIGHT_CLICK: {
    title: 'Right-Click Used',
    reason: 'Right-click is not allowed during the examination.',
  },
  TAB_SWITCH: {
    title: 'App Switched',
    reason:
      'You switched away from the examination app. Stay in this screen until you submit.',
  },
  WINDOW_BLUR: {
    title: 'Exam Screen Left',
    reason:
      'The examination screen lost focus because another app or overlay was opened.',
  },
  FULLSCREEN_EXIT: {
    title: 'Fullscreen Exited',
    reason: 'You exited fullscreen mode. The examination must be taken in fullscreen.',
  },
};

function violationDetails(eventType: string) {
  return (
    VIOLATION_DETAILS[eventType] || {
      title: 'Proctoring Violation',
      reason: 'A proctoring rule was violated.',
    }
  );
}

function safeUserError(error: any, fallback: string): string {
  if (error?.data?.message) return String(error.data.message);
  if (error?.status === 0) return error.message || fallback;
  return error?.message || fallback;
}

function getLiveKitVideoTrackComponent(): React.ComponentType<any> | null {
  if (!isLiveKitNativeAvailable()) {
    return null;
  }
  try {
    const lk = require('@livekit/react-native');
    return lk?.VideoTrack || null;
  } catch {
    return null;
  }
}

export function ExamScreen() {
  const navigation = useNavigation<NavProp>();
  const { width } = useWindowDimensions();
  const { student, token } = useAuth();
  const {
    examSettings,
    settingsLoaded,
    camera,
    microphone,
    fullscreen,
    resetSystemCheck,
    liveKitOwnsCamera,
    permissionPromptActive,
  } = useSystemCheck();
  const { reportEvent: queueEvent } = useMonitoring();
  const { logoSource } = useBranding();
  const { localCameraTrackRef, cameraStatus } = useLiveInvigilation();
  const {
    sessionId,
    examMeta,
    subjectsMeta,
    currentQuestion,
    timeLeft,
    submitted,
    examComplete,
    banners,
    setBanners,
    saveToastOn,
    setSaveToastOn,
    getAns,
    setAns,
    saveAnswerDraft,
    questionItems,
    draftStatus,
    examLoading,
    examInitError,
    setExamInitError,
    initExam,
    lockAnswerAndAdvance,
    waitingForStart,
    examTimeLeft,
    answers,
    finalizeSubmission,
  } = useExam();

  // Only capture ML Kit frames via expo-camera when LiveKit does not hold the hardware camera.
  const face = useFaceDetection(
    camera.cameraRef,
    camera.ready && examSettings.faceDetectionEnabled && !liveKitOwnsCamera,
    false
  );

  const [fullscreenExited, setFullscreenExited] = useState(false);
  const [isOnline, setIsOnline] = useState(true);
  const [isAdvancing, setIsAdvancing] = useState(false);
  const [autoAdvanceRetry, setAutoAdvanceRetry] = useState(0);
  const [noAnswerMessage, setNoAnswerMessage] = useState(false);
  const [violation, setViolation] = useState<{
    id: number;
    eventType: string;
    eventMessage: string;
    violationNumber: number;
    saveState: 'saving' | 'recorded' | 'not-recorded' | 'pending';
  } | null>(null);
  const [queuedViolationCount, setQueuedViolationCount] = useState(0);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [submitConfirmOpen, setSubmitConfirmOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [multipleRetry, setMultipleRetry] = useState(0);

  const advancingRef = useRef(false);
  const questionStartRef = useRef(monotonicNow());
  const goNextRef = useRef<(automatic?: boolean) => Promise<void>>(async () => {});
  const expiredQuestionIdRef = useRef<string | null>(null);
  const examDeadlineHandledRef = useRef(false);
  const lastFocusLossRef = useRef(0);
  const wasBackgroundRef = useRef(false);
  const pendingReturnViolationRef = useRef<{
    id: number;
    eventType: string;
    eventMessage: string;
    violationNumber: number;
    saveState: 'saving' | 'recorded' | 'not-recorded' | 'pending';
  } | null>(null);
  const violationCountRef = useRef(0);
  const activeViolationRef = useRef<{
    id: number;
    eventType: string;
    eventMessage: string;
    violationNumber: number;
    saveState: 'saving' | 'recorded' | 'not-recorded' | 'pending';
  } | null>(null);
  const violationQueueRef = useRef<
    Array<{
      id: number;
      eventType: string;
      eventMessage: string;
      violationNumber: number;
      saveState: 'saving' | 'recorded' | 'not-recorded' | 'pending';
    }>
  >([]);
  const initializedForRef = useRef<string | null>(null);
  const permissionPromptRef = useRef(permissionPromptActive);
  permissionPromptRef.current = permissionPromptActive;

  const addBanner = useCallback(
    (type: 'info' | 'danger' | 'offline', text: string, autoHideMs: number | null = 3500) => {
      const id = `${Date.now()}-${Math.random()}`;
      setBanners((prev) => [...prev, { id, type, text }]);
      if (autoHideMs) {
        setTimeout(() => {
          setBanners((prev) => prev.filter((b) => b.id !== id));
        }, autoHideMs);
      }
    },
    [setBanners]
  );

  const dismissBanner = useCallback(
    (id: string) => {
      setBanners((prev) => prev.filter((b) => b.id !== id));
    },
    [setBanners]
  );

  const reportEventDetails = useCallback(
    async (eventType: string, eventMessage: string) => {
      if (!sessionId || submitted) return null;
      try {
        return await queueEvent(eventType, eventMessage);
      } catch (error: any) {
        if (error?.data?.blocked) {
          setViolation(null);
          setExamInitError({
            message: safeUserError(error, 'The examination has been blocked.'),
            status: error.status,
            data: error.data,
          });
          return { blocked: true };
        }
        return null;
      }
    },
    [sessionId, submitted, queueEvent, setExamInitError]
  );

  const reportEvent = useCallback(
    async (eventType: string, eventMessage: string) => {
      const response = await reportEventDetails(eventType, eventMessage);
      return !!response && response.recorded !== false;
    },
    [reportEventDetails]
  );

  const dismissCurrentViolation = useCallback(() => {
    const next = violationQueueRef.current.shift() || null;
    activeViolationRef.current = next;
    setViolation(next);
    setQueuedViolationCount(violationQueueRef.current.length);
  }, []);

  const reportViolation = useCallback(
    (eventType: string, eventMessage: string) => {
      if (!sessionId || submitted) return false;
      const id = Date.now() + Math.random();
      violationCountRef.current += 1;
      const entry: {
        id: number;
        eventType: string;
        eventMessage: string;
        violationNumber: number;
        saveState: 'saving' | 'recorded' | 'not-recorded' | 'pending';
      } = {
        id,
        eventType,
        eventMessage,
        violationNumber: violationCountRef.current,
        saveState: 'saving',
      };

      const currentActive = activeViolationRef.current;
      if (!currentActive) {
        activeViolationRef.current = entry;
        setViolation(entry);
      } else if (currentActive.eventType === eventType) {
        activeViolationRef.current = entry;
        setViolation(entry);
      } else if (!violationQueueRef.current.some((item) => item.eventType === eventType)) {
        violationQueueRef.current.push(entry);
        setQueuedViolationCount(violationQueueRef.current.length);
      }

      if (AppState.currentState !== 'active') {
        pendingReturnViolationRef.current = entry;
      }

      void reportEventDetails(eventType, eventMessage).then((response: any) => {
        if (response?.blocked) {
          violationQueueRef.current = [];
          activeViolationRef.current = null;
          pendingReturnViolationRef.current = null;
          setQueuedViolationCount(0);
          setViolation(null);
          return;
        }
        const saveState: 'recorded' | 'not-recorded' | 'pending' =
          response?.recorded === false
            ? 'not-recorded'
            : response?.recorded
              ? 'recorded'
              : 'pending';

        if (pendingReturnViolationRef.current?.id === id) {
          pendingReturnViolationRef.current = { ...pendingReturnViolationRef.current, saveState };
        }
        violationQueueRef.current = violationQueueRef.current.map((item) =>
          item.id === id ? { ...item, saveState } : item
        );
        setViolation((current) => {
          if (current?.id !== id) return current;
          const updated = { ...current, saveState };
          activeViolationRef.current = updated;
          return updated;
        });
      });
      return true;
    },
    [sessionId, submitted, reportEventDetails]
  );

  const reportFocusLoss = useCallback(
    (eventType: string, eventMessage: string) => {
      const now = Date.now();
      if (now - lastFocusLossRef.current < FOCUS_LOSS_COALESCE_MS) return;
      lastFocusLossRef.current = now;
      reportViolation(eventType, eventMessage);
    },
    [reportViolation]
  );

  const {
    pausedState,
    terminatedState,
    adminWarning,
    dismissAdminWarning,
    refreshControlState,
  } = useExamRealtime({
    enabled: Boolean(student && token && !submitted && !examComplete),
    token,
    sessionId,
    onPaused: (state) => {
      setExamInitError((prev: any) =>
        prev || {
          message: state?.reason || 'Examination paused by the invigilator.',
          status: 403,
          data: { status: 'PAUSED', code: 'EXAM_PAUSED', pauseReason: state?.reason },
        }
      );
    },
    onResumed: () => {
      setExamInitError((prev: any) =>
        prev?.data?.status === 'PAUSED' ? null : prev
      );
      void initExam();
    },
    onForceSubmitted: () => {
      void initExam().then((res) => {
        if (res?.submitted) {
          navigation.reset({ index: 0, routes: [{ name: 'Success' }] });
        }
      });
    },
    onTerminated: (state) => {
      setExamInitError({
        message:
          state?.reason ||
          'Your examination has been terminated by the administrator.',
        status: 403,
        data: {
          status: 'TERMINATED',
          code: 'EXAM_TERMINATED',
          terminationReason: state?.reason,
        },
      });
    },
    onSessionConflict: () => {
      addBanner(
        'danger',
        '⚠ Another examination session was detected on your account.',
        6000
      );
      void reportEvent(
        'MULTIPLE_SESSION',
        'Concurrent exam session or duplicate device detected.'
      );
    },
  });

  const isExamPaused =
    Boolean(pausedState) || examInitError?.data?.status === 'PAUSED';
  const isExamTerminated =
    Boolean(terminatedState) || examInitError?.data?.status === 'TERMINATED';

  const activeFullscreenRequired =
    settingsLoaded && examSettings.fullscreenRequired && fullscreen.supported;

  useEffect(() => {
    if (!student) {
      initializedForRef.current = null;
      return;
    }
    if (
      !settingsLoaded ||
      (activeFullscreenRequired && !fullscreen.isFullscreen) ||
      (examSettings.cameraRequired && !camera.ready && !liveKitOwnsCamera) ||
      (examSettings.microphoneRequired && !microphone.ready)
    ) {
      return;
    }
    if (initializedForRef.current === student.registrationId) return;
    initializedForRef.current = student.registrationId;
    void initExam().then((res) => {
      if (res.success && res.examComplete) {
        navigation.reset({
          index: 0,
          routes: [{ name: res.submitted ? 'Success' : 'Summary' }],
        });
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    student,
    settingsLoaded,
    activeFullscreenRequired,
    fullscreen.isFullscreen,
    examSettings.cameraRequired,
    camera.ready,
    liveKitOwnsCamera,
    examSettings.microphoneRequired,
    microphone.ready,
  ]);

  useEffect(() => {
    if (!student || !token || !sessionId) return undefined;
    recordPresence(token, 'IN_EXAM').catch(() => {});
    const interval = setInterval(() => {
      recordPresence(token, 'IN_EXAM').catch(() => {});
    }, 10000);
    return () => clearInterval(interval);
  }, [student, token, sessionId]);

  const q = currentQuestion;
  const ans = q ? getAns(q.id) : { sel: null };
  const examReady = !examLoading && !examInitError && !!q;

  const selectOption = (optIdx: number) => {
    if (advancingRef.current || !q || timeLeft <= 0 || examTimeLeft === 0) return;
    if (activeFullscreenRequired && !fullscreen.isFullscreen) return;
    setAns(q.id, { sel: optIdx });
    setNoAnswerMessage(false);
    saveAnswerDraft(q.id, LETTERS[optIdx]).catch((error) => {
      addBanner(
        'danger',
        safeUserError(error, 'Unable to save your answer. Please retry.'),
        4000
      );
    });
  };

  const clearResponse = () => {
    if (!q || advancingRef.current || timeLeft <= 0 || examTimeLeft === 0) return;
    if (activeFullscreenRequired && !fullscreen.isFullscreen) return;
    setAns(q.id, { sel: null });
    saveAnswerDraft(q.id, null).catch((error) => {
      addBanner(
        'danger',
        safeUserError(error, 'Unable to clear your response. Please retry.'),
        4000
      );
    });
  };

  const goNext = async (automatic = false) => {
    if (advancingRef.current) return;
    if (!automatic && activeFullscreenRequired && !fullscreen.isFullscreen) return;
    advancingRef.current = true;
    setIsAdvancing(true);

    const finishedSubjectName = q?.subjectName;
    const timeSpentSeconds = Math.max(
      0,
      Math.round((monotonicNow() - questionStartRef.current) / 1000)
    );

    try {
      const res = await lockAnswerAndAdvance(timeSpentSeconds);
      setSaveToastOn(true);
      setTimeout(() => setSaveToastOn(false), 1200);

      if (res.examComplete) {
        navigation.reset({
          index: 0,
          routes: [
            { name: res.autoSubmitted || res.submitted ? 'Success' : 'Summary' },
          ],
        });
        return;
      }

      if (res.sectionComplete && finishedSubjectName) {
        addBanner(
          'info',
          `${finishedSubjectName} section complete. Moving to the next section.`,
          3000
        );
      }
    } catch (error: any) {
      advancingRef.current = false;
      setIsAdvancing(false);
      if (error?.status === 0) {
        expiredQuestionIdRef.current = null;
        examDeadlineHandledRef.current = false;
        setTimeout(() => setAutoAdvanceRetry((count) => count + 1), 5000);
      }
      if (error?.data?.status === 'SUBMITTED' || error?.data?.submittedAt) {
        await initExam();
        navigation.reset({ index: 0, routes: [{ name: 'Success' }] });
        return;
      }
      if (['BLOCKED', 'PAUSED', 'TERMINATED'].includes(error?.data?.status)) {
        setExamInitError({
          message: safeUserError(error, 'The examination state changed.'),
          status: error.status,
          data: error.data,
        });
        return;
      }
      if (error?.status === 401) {
        setExamInitError({
          message:
            'Your session has expired. Your progress has been saved — please log in again to continue this exam.',
          status: 401,
          data: { status: 'SESSION_EXPIRED' },
        });
        return;
      }
      if (error?.status === 409) {
        const res = await initExam();
        if (res.success && res.examComplete) {
          navigation.reset({
            index: 0,
            routes: [{ name: res.submitted ? 'Success' : 'Summary' }],
          });
        }
        return;
      }
      addBanner(
        'danger',
        safeUserError(
          error,
          'Unable to save your answer. Please check your connection and try again.'
        ),
        5000
      );
    }
  };

  goNextRef.current = goNext;

  const currentQuestionId = q?.id;
  useEffect(() => {
    questionStartRef.current = monotonicNow();
    advancingRef.current = false;
    setIsAdvancing(false);
    setNoAnswerMessage(false);
  }, [currentQuestionId]);

  useEffect(() => {
    if (
      !examReady ||
      !isOnline ||
      isExamPaused ||
      isExamTerminated ||
      timeLeft > 0 ||
      !currentQuestionId
    ) {
      return;
    }
    if (expiredQuestionIdRef.current === currentQuestionId) return;
    expiredQuestionIdRef.current = currentQuestionId;
    void goNextRef.current(true);
  }, [
    examReady,
    isOnline,
    isExamPaused,
    isExamTerminated,
    timeLeft,
    currentQuestionId,
    autoAdvanceRetry,
  ]);

  useEffect(() => {
    if (
      examReady &&
      isOnline &&
      !isExamPaused &&
      !isExamTerminated &&
      examTimeLeft === 0 &&
      !examDeadlineHandledRef.current
    ) {
      examDeadlineHandledRef.current = true;
      void goNextRef.current(true);
    } else if (examTimeLeft !== null && examTimeLeft > 0) {
      examDeadlineHandledRef.current = false;
    }
  }, [
    examReady,
    isOnline,
    isExamPaused,
    isExamTerminated,
    examTimeLeft,
    autoAdvanceRetry,
  ]);

  useEffect(() => {
    if (submitted) {
      navigation.reset({ index: 0, routes: [{ name: 'Success' }] });
    }
  }, [submitted, navigation]);

  // Monitor AppState for backgrounding / app switching (ignoring native permission prompts).
  useEffect(() => {
    if (!examReady || submitted) return undefined;
    const sub = AppState.addEventListener('change', (nextState: AppStateStatus) => {
      if (permissionPromptRef.current) return;
      if (nextState === 'background' || nextState === 'inactive') {
        wasBackgroundRef.current = true;
        reportFocusLoss(
          nextState === 'background' ? 'TAB_SWITCH' : 'WINDOW_BLUR',
          nextState === 'background'
            ? 'Student switched away from the exam app.'
            : 'Exam screen lost focus.'
        );
      } else if (nextState === 'active' && wasBackgroundRef.current) {
        wasBackgroundRef.current = false;
        void reportEvent('TAB_VISIBLE', 'Student returned to exam app.');
        // Re-surface the violation popup cleanly on foreground return without double-recording
        const pending = pendingReturnViolationRef.current;
        pendingReturnViolationRef.current = null;
        if (pending && !activeViolationRef.current) {
          activeViolationRef.current = pending;
          setViolation(pending);
        }
      }
    });
    return () => sub.remove();
  }, [examReady, submitted, reportFocusLoss, reportEvent]);

  // Track Android fullscreen drops (ignoring native permission prompts).
  const prevFullscreenRef = useRef(fullscreen.isFullscreen);
  useEffect(() => {
    if (permissionPromptRef.current) return;
    const exited = activeFullscreenRequired && !fullscreen.isFullscreen;
    setFullscreenExited(exited);
    if (prevFullscreenRef.current && exited) {
      reportFocusLoss('FULLSCREEN_EXIT', 'Student exited fullscreen mode.');
    }
    prevFullscreenRef.current = fullscreen.isFullscreen;
  }, [activeFullscreenRequired, fullscreen.isFullscreen, reportFocusLoss]);

  // Camera drop detection (covering both LiveKit stream and native camera)
  const cameraWasActiveRef = useRef(false);
  useEffect(() => {
    if (!examReady || submitted || !examSettings.cameraRequired) return;
    const isLiveActive = liveKitOwnsCamera ? cameraStatus === 'ACTIVE' : camera.ready;
    if (isLiveActive) {
      cameraWasActiveRef.current = true;
    } else if (cameraWasActiveRef.current) {
      const isDropped = liveKitOwnsCamera
        ? ['ERROR', 'DISABLED', 'DENIED'].includes(cameraStatus)
        : !camera.ready;
      if (isDropped) {
        cameraWasActiveRef.current = false;
        reportViolation(
          'CAMERA_DISABLED',
          camera.error || 'Your camera feed was blocked, turned off or disconnected. Keep your camera on for the entire examination.'
        );
      }
    }
  }, [examReady, submitted, cameraStatus, camera.ready, camera.error, liveKitOwnsCamera, examSettings.cameraRequired, reportViolation]);

  // Network connectivity listener.
  const disconnectedAtRef = useRef<number | null>(null);
  const wasOnlineRef = useRef(true);
  useEffect(() => {
    const handleState = (connected: boolean) => {
      setIsOnline(connected);
      if (wasOnlineRef.current && !connected) {
        wasOnlineRef.current = false;
        disconnectedAtRef.current = Date.now();
        void reportEvent('NETWORK_DISCONNECT', 'Network connection lost.');
        addBanner(
          'offline',
          '📡 Connection lost. Attempting to reconnect — your last saved answer is safe.',
          null
        );
      } else if (!wasOnlineRef.current && connected) {
        wasOnlineRef.current = true;
        setBanners((prev) => prev.filter((b) => b.type !== 'offline'));
        const downForSeconds = disconnectedAtRef.current
          ? Math.round((Date.now() - disconnectedAtRef.current) / 1000)
          : null;
        disconnectedAtRef.current = null;
        void reportEvent(
          'NETWORK_RECONNECT',
          downForSeconds != null
            ? `Connection restored after ~${downForSeconds}s offline.`
            : 'Connection restored.'
        ).then((confirmed) => {
          addBanner(
            'info',
            confirmed
              ? '✓ Connection restored. This activity has been recorded.'
              : '✓ Connection restored.',
            3500
          );
        });
      }
    };

    void NetInfo.fetch().then((s) => handleState(s.isConnected !== false));
    const unsub = NetInfo.addEventListener((s) =>
      handleState(s.isConnected !== false)
    );
    return unsub;
  }, [addBanner, reportEvent, setBanners]);

  usePreventBackNavigation({
    onBlocked: () => addBanner('info', 'Going back is disabled during the examination.', 3000),
  });

  // Microphone loss detection.
  const micReady = microphone.ready;
  const micWasReadyRef = useRef(false);
  useEffect(() => {
    if (!examReady || submitted || !examSettings.microphoneRequired) return;
    if (micReady) {
      micWasReadyRef.current = true;
    } else if (micWasReadyRef.current && !microphone.needsActivation) {
      micWasReadyRef.current = false;
      reportViolation(
        'MICROPHONE_DISABLED',
        microphone.error || 'Microphone became unavailable during the exam.'
      );
    }
  }, [
    examReady,
    submitted,
    micReady,
    microphone.needsActivation,
    microphone.error,
    examSettings.microphoneRequired,
    reportViolation,
  ]);

  useEffect(() => {
    if (
      !examReady ||
      submitted ||
      !examSettings.microphoneRequired ||
      !micReady ||
      microphone.activity !== 'no-signal'
    ) {
      return undefined;
    }
    const timer = setTimeout(() => {
      reportViolation(
        'MICROPHONE_DISABLED',
        'Microphone delivered no audio signal for 30 seconds (muted at the device or failed).'
      );
    }, MIC_NO_SIGNAL_REPORT_MS);
    return () => clearTimeout(timer);
  }, [
    examReady,
    submitted,
    microphone.activity,
    micReady,
    examSettings.microphoneRequired,
    reportViolation,
  ]);

  // Continuous ML Kit face detection monitoring.
  const faceStateRef = useRef('single');
  const noFaceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (
      !examReady ||
      submitted ||
      !examSettings.faceDetectionEnabled ||
      liveKitOwnsCamera ||
      !camera.ready ||
      face.modelLoading ||
      face.modelError
    ) {
      return undefined;
    }

    const state = face.faceState;
    if (state === 'checking') {
      if (noFaceTimerRef.current) {
        clearTimeout(noFaceTimerRef.current);
        noFaceTimerRef.current = null;
      }
      return undefined;
    }

    if (state === 'multiple') {
      if (noFaceTimerRef.current) {
        clearTimeout(noFaceTimerRef.current);
        noFaceTimerRef.current = null;
      }
      faceStateRef.current = 'multiple';
      return undefined;
    }

    if (state === 'none') {
      if (faceStateRef.current === 'none' || noFaceTimerRef.current) return undefined;
      noFaceTimerRef.current = setTimeout(() => {
        noFaceTimerRef.current = null;
        faceStateRef.current = 'none';
        reportViolation('NO_FACE', 'No face detected in camera frame.');
      }, NO_FACE_GRACE_MS);
      return undefined;
    }

    if (noFaceTimerRef.current) {
      clearTimeout(noFaceTimerRef.current);
      noFaceTimerRef.current = null;
    }
    faceStateRef.current = 'single';
    return undefined;
  }, [
    examReady,
    submitted,
    face.faceState,
    face.faceCount,
    face.modelLoading,
    face.modelError,
    camera.ready,
    liveKitOwnsCamera,
    examSettings.faceDetectionEnabled,
    reportViolation,
  ]);

  const multipleWarnedRef = useRef(false);
  const multipleSendingRef = useRef(false);
  const faceCountRef = useRef(0);
  faceCountRef.current = face.faceCount;
  const popupOpen = violation !== null;
  const multipleActive =
    examReady &&
    !submitted &&
    examSettings.faceDetectionEnabled &&
    !liveKitOwnsCamera &&
    camera.ready &&
    !face.modelLoading &&
    !face.modelError &&
    face.faceState === 'multiple';

  useEffect(() => {
    if (!multipleActive) {
      if (face.faceState === 'single' || face.faceState === 'none') {
        multipleWarnedRef.current = false;
      }
      return undefined;
    }
    if (popupOpen || multipleSendingRef.current) return undefined;
    const delay = multipleWarnedRef.current ? MULTIPLE_FACE_REPEAT_MS : 0;
    const timer = setTimeout(() => {
      multipleSendingRef.current = true;
      multipleWarnedRef.current = true;
      const ok = reportViolation(
        'MULTIPLE_FACE',
        `${faceCountRef.current} faces detected in frame.`
      );
      if (!ok) {
        setTimeout(() => setMultipleRetry((n) => n + 1), MULTIPLE_FACE_UNRECORDED_RETRY_MS);
      }
      multipleSendingRef.current = false;
    }, delay);
    return () => clearTimeout(timer);
  }, [multipleActive, popupOpen, multipleRetry, face.faceState, reportViolation]);

  const handleSubmitExam = async () => {
    if (submitting || advancingRef.current) return;
    if (activeFullscreenRequired && !fullscreen.isFullscreen) return;
    advancingRef.current = true;
    setSubmitting(true);
    setSubmitError('');
    try {
      await finalizeSubmission();
      navigation.reset({ index: 0, routes: [{ name: 'Success' }] });
    } catch (error: any) {
      if (error?.data?.submittedAt || error?.data?.status === 'SUBMITTED') {
        await initExam();
        navigation.reset({ index: 0, routes: [{ name: 'Success' }] });
        return;
      }
      advancingRef.current = false;
      if (error?.data?.status === 'BLOCKED') {
        setSubmitConfirmOpen(false);
        setExamInitError({
          message: safeUserError(error, 'The examination has been blocked.'),
          status: error.status,
          data: error.data,
        });
        return;
      }
      if (error?.status === 401) {
        setSubmitConfirmOpen(false);
        setExamInitError({
          message:
            'Your session has expired. Your progress has been saved — please log in again to continue this exam.',
          status: 401,
          data: { status: 'SESSION_EXPIRED' },
        });
        return;
      }
      setSubmitError(
        safeUserError(
          error,
          'Unable to submit your examination. Please check your connection and try again.'
        )
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (!student) return null;

  if (waitingForStart) {
    return (
      <ExamWaitingRoom
        waitingForStart={waitingForStart}
        onRefresh={() => {
          void initExam();
        }}
        examName={student.examName}
      />
    );
  }

  if (examLoading) {
    const waitingFullscreen = activeFullscreenRequired && !fullscreen.isFullscreen;
    return (
      <View style={styles.root}>
        <GTSTHeader />
        <View style={styles.centerWrap}>
          <GTSTCard style={styles.centerCard}>
            {waitingFullscreen ? (
              <>
                <Text style={styles.stateTitle}>Fullscreen Mode Required</Text>
                <Text style={styles.stateDesc}>
                  {fullscreen.supported
                    ? 'Please enter fullscreen mode to load your examination.'
                    : 'Fullscreen mode is not supported on this device.'}
                </Text>
                {fullscreen.supported ? (
                  <GTSTButton
                    title="Enter Fullscreen & Start Exam"
                    onPress={() => {
                      void fullscreen.enterFullscreen();
                    }}
                  />
                ) : null}
              </>
            ) : (
              <Text style={styles.stateDesc}>Loading your examination…</Text>
            )}
          </GTSTCard>
        </View>
        <GTSTFooter />
      </View>
    );
  }

  if (isExamTerminated) {
    const reasonText =
      terminatedState?.reason ||
      examInitError?.data?.terminationReason ||
      examInitError?.message;
    return (
      <View style={styles.root}>
        <GTSTHeader />
        <View style={styles.centerWrap}>
          <GTSTCard style={[styles.centerCard, styles.dangerBorder]}>
            <Text style={styles.stateTitle}>
              Examination Terminated by Administrator
            </Text>
            <Text style={styles.stateDesc}>
              {reasonText ||
                'Your examination session has been terminated. Any saved progress up to termination has been logged.'}
            </Text>
            <GTSTButton
              title="Return to Home"
              onPress={() =>
                navigation.reset({ index: 0, routes: [{ name: 'Landing' }] })
              }
            />
          </GTSTCard>
        </View>
        <GTSTFooter />
      </View>
    );
  }

  if (isExamPaused) {
    const reasonText =
      pausedState?.reason ||
      examInitError?.data?.pauseReason ||
      examInitError?.message;
    return (
      <View style={styles.root}>
        <GTSTHeader />
        <View style={styles.centerWrap}>
          <GTSTCard style={[styles.centerCard, styles.pausedBorder]}>
            <Text style={[styles.stateTitle, { color: COLORS.warning }]}>
              Examination Paused by Invigilator
            </Text>
            <Text style={styles.stateDesc}>
              {reasonText ||
                'Your exam timer is paused while the administrator reviews your session. Please keep this app open.'}
            </Text>
            <Text style={styles.stateSub}>
              Your examination will resume automatically as soon as the invigilator clears the pause.
            </Text>
            <GTSTButton
              title="Check Resume Status"
              onPress={() => {
                void refreshControlState().then((snap: any) => {
                  if (snap?.status === 'IN_PROGRESS') {
                    setExamInitError(null);
                    void initExam();
                  }
                });
              }}
            />
          </GTSTCard>
        </View>
        <GTSTFooter />
      </View>
    );
  }

  if (examInitError) {
    const alreadySubmitted = examInitError.data?.status === 'SUBMITTED';
    const isBlocked =
      examInitError.data?.status === 'BLOCKED' ||
      examInitError.data?.blocked === true;
    const isSessionExpired =
      examInitError.status === 401 ||
      examInitError.data?.status === 'SESSION_EXPIRED';
    const needsPreflight = ['PREFLIGHT_REQUIRED', 'RULES_NOT_ACCEPTED'].includes(
      examInitError.data?.code
    );
    const title = alreadySubmitted
      ? 'Exam Already Submitted'
      : isBlocked
        ? 'Examination Blocked'
        : isSessionExpired
          ? 'Session Expired'
          : needsPreflight
            ? 'System Check Required'
            : 'Unable to Load Examination';

    return (
      <View style={styles.root}>
        <GTSTHeader />
        <View style={styles.centerWrap}>
          <GTSTCard style={[styles.centerCard, styles.dangerBorder]}>
            <Text style={styles.stateTitle}>{title}</Text>
            <Text style={styles.stateDesc}>{examInitError.message}</Text>
            <GTSTButton
              title={
                alreadySubmitted
                  ? 'Continue'
                  : isBlocked
                    ? 'Return to Home'
                    : isSessionExpired
                      ? 'Log In Again'
                      : needsPreflight
                        ? 'Go to System Check'
                        : 'Retry'
              }
              onPress={() => {
                if (alreadySubmitted) {
                  navigation.reset({ index: 0, routes: [{ name: 'Success' }] });
                } else if (isBlocked || isSessionExpired) {
                  navigation.reset({ index: 0, routes: [{ name: 'Landing' }] });
                } else if (needsPreflight) {
                  resetSystemCheck();
                  navigation.reset({ index: 0, routes: [{ name: 'SystemCheck' }] });
                } else {
                  void initExam();
                }
              }}
            />
          </GTSTCard>
        </View>
        <GTSTFooter />
      </View>
    );
  }

  if (!examReady || !q) {
    return (
      <View style={styles.root}>
        <GTSTHeader />
        <View style={styles.centerWrap}>
          <GTSTCard style={styles.centerCard}>
            <Text style={styles.stateDesc}>Preparing your examination…</Text>
            <GTSTButton
              title="Retry Loading Exam"
              size="sm"
              onPress={() => {
                void initExam();
              }}
            />
          </GTSTCard>
        </View>
        <GTSTFooter />
      </View>
    );
  }

  const totalQuestions =
    questionItems.length ||
    examMeta?.totalQuestions ||
    subjectsMeta.reduce((sum, subject) => sum + subject.questionCount, 0);
  const position = questionItems.findIndex((item) => item.id === q.id);
  const currentOverallNumber =
    q.sequenceNumber || (position >= 0 ? position + 1 : 1);
  const completedCount = Math.max(0, currentOverallNumber - 1);
  const progressPercent = totalQuestions
    ? Math.round((completedCount / totalQuestions) * 100)
    : 0;
  const answerDisabled =
    isAdvancing ||
    submitting ||
    timeLeft <= 0 ||
    examTimeLeft === 0 ||
    !settingsLoaded ||
    (activeFullscreenRequired && !fullscreen.isFullscreen);

  const isAnswered = (questionId: string) =>
    (answers[questionId]?.sel ?? null) !== null;

  const subjectSummary: Array<{
    key: string;
    name: string;
    total: number;
    answered: number;
    questions: NavigationQuestionItem[];
  }> = [];
  const subjectByKey = new Map<string, (typeof subjectSummary)[number]>();

  questionItems.forEach((item) => {
    let entry = subjectByKey.get(item.subjectKey);
    if (!entry) {
      const name =
        item.subjectName ||
        subjectsMeta.find((s) => s.subjectKey === item.subjectKey)?.subjectName ||
        (item.subjectKey === q.subjectKey ? q.subjectName : item.subjectKey);
      entry = { key: item.subjectKey, name, total: 0, answered: 0, questions: [] };
      subjectByKey.set(item.subjectKey, entry);
      subjectSummary.push(entry);
    }
    entry.total += 1;
    if (isAnswered(item.id)) entry.answered += 1;
    entry.questions.push(item);
  });

  if (subjectSummary.length === 0) {
    subjectsMeta
      .filter((s) => s.questionCount > 0)
      .forEach((s) =>
        subjectSummary.push({
          key: s.subjectKey,
          name: s.subjectName,
          total: s.questionCount,
          answered: s.subjectKey === q.subjectKey && ans.sel !== null ? 1 : 0,
          questions: [],
        })
      );
  }

  const totalAnswered = subjectSummary.reduce((sum, s) => sum + s.answered, 0);
  const totalUnanswered = Math.max(0, totalQuestions - totalAnswered);

  const reviewStatus = (item: NavigationQuestionItem) => {
    const number =
      item.sequenceNumber ?? (item.position != null ? item.position + 1 : 0);
    if (item.id === q.id) return isAnswered(item.id) ? 'current answered' : 'current';
    if (isAnswered(item.id)) return 'answered';
    return number < currentOverallNumber ? 'unanswered' : 'upcoming';
  };

  const finalWarningActive =
    examTimeLeft !== null &&
    examTimeLeft > 0 &&
    examTimeLeft <= FINAL_WARNING_SECONDS &&
    !submitted;
  const questionWarningActive =
    timeLeft != null &&
    timeLeft > 0 &&
    timeLeft <= FINAL_WARNING_SECONDS &&
    !submitted &&
    !isAdvancing &&
    examTimeLeft !== 0;

  const isWide = width >= 920;
  const LiveKitVideoTrack = getLiveKitVideoTrackComponent();

  const renderProctorMonitorCard = () => {
    const noSignal =
      examSettings.microphoneRequired &&
      micReady &&
      microphone.activity === 'no-signal';
    const issues: string[] = [];
    if (examSettings.cameraRequired && !camera.ready && !liveKitOwnsCamera) {
      issues.push('camera');
    }
    if (
      examSettings.microphoneRequired &&
      (!micReady || microphone.activity === 'no-signal')
    ) {
      issues.push('microphone');
    }
    if (activeFullscreenRequired && fullscreenExited) issues.push('fullscreen');
    if (!isOnline) issues.push('network');
    const allGood = issues.length === 0;

    return (
      <GTSTCard style={styles.sideCard}>
        <Text style={styles.sideHeading}>Proctoring Monitor</Text>

        {camera.error && !liveKitOwnsCamera ? (
          <View style={styles.miniErrBox}>
            <Text style={styles.miniErrText}>{camera.error}</Text>
            <GTSTButton title="Retry Camera" size="sm" onPress={camera.retry} />
          </View>
        ) : (
          <GTSTBadge
            label={
              camera.ready || liveKitOwnsCamera
                ? '✓ Camera Active'
                : '⏳ Connecting…'
            }
            tone={camera.ready || liveKitOwnsCamera ? 'success' : 'pending'}
          />
        )}

        {examSettings.faceDetectionEnabled && camera.ready && face.lowLight ? (
          <Text style={styles.lowLightHint}>
            💡 Low light — face your screen towards a light so your face stays clearly visible.
          </Text>
        ) : null}

        <View style={styles.micBlock}>
          {microphone.needsActivation ? (
            <GTSTButton
              title="Resume Microphone Monitoring"
              size="sm"
              onPress={() => {
                void microphone.resume();
              }}
            />
          ) : null}
          <Text style={styles.micLabel}>🎤 Microphone</Text>
          {microphone.error ? (
            <View style={styles.miniErrBox}>
              <Text style={styles.miniErrText}>{microphone.error}</Text>
              <GTSTButton
                title="Retry Microphone"
                size="sm"
                onPress={microphone.retry}
              />
            </View>
          ) : (
            <>
              <View style={styles.examMicMeter}>
                {Array.from({ length: 14 }).map((_, i) => {
                  const threshold = ((i + 1) / 14) * 100;
                  const active = microphone.ready && microphone.level >= threshold;
                  return (
                    <View
                      key={i}
                      style={[
                        styles.examMicBar,
                        active && styles.examMicBarActive,
                        { height: 6 + (i / 14) * 24 },
                      ]}
                    />
                  );
                })}
              </View>
              <GTSTBadge
                label={
                  !examSettings.microphoneRequired
                    ? '— Not Required'
                    : !micReady
                      ? '⏳ Connecting…'
                      : noSignal
                        ? '⚠ No signal — check microphone'
                        : MIC_ACTIVITY_LABEL[microphone.activity] || '✓ Active'
                }
                tone={
                  noSignal
                    ? 'error'
                    : !examSettings.microphoneRequired || micReady
                      ? 'success'
                      : 'pending'
                }
              />
            </>
          )}
        </View>

        <View style={styles.statusSummaryBadge}>
          <GTSTBadge
            label={
              allGood
                ? '✓ Proctoring Status: All Systems Active'
                : `⚠ Proctoring Status: Issue — ${issues.join(', ')}`
            }
            tone={allGood ? 'success' : 'error'}
          />
        </View>

        <View style={styles.secureNote}>
          <Text style={styles.secureNoteText}>
            🔒 Secure Examination Mode is active. Camera and microphone are being monitored for the entire duration of the exam.
          </Text>
        </View>
      </GTSTCard>
    );
  };

  const renderSubjectSummaryCards = () => (
    <View style={styles.subjectList}>
      {subjectSummary.map((subject) => {
        const pct = subject.total
          ? Math.round((subject.answered / subject.total) * 100)
          : 0;
        const active = subject.key === q.subjectKey;
        return (
          <View
            key={subject.key}
            style={[styles.subjectCard, active && styles.subjectCardActive]}
          >
            <View style={styles.subjectHead}>
              <Text style={styles.subjectName}>{subject.name}</Text>
              <Text style={styles.subjectCount}>
                <Text style={styles.subjectCountBold}>{subject.answered}</Text> /{' '}
                {subject.total} Answered
              </Text>
            </View>
            <View style={styles.subjectTrack}>
              <View style={[styles.subjectFill, { width: `${pct}%` }]} />
            </View>
            {subject.questions.length > 0 ? (
              <View style={styles.subjectNumGrid}>
                {subject.questions.map((item) => {
                  const status = reviewStatus(item);
                  const number =
                    item.sequenceNumber ??
                    (item.position != null ? item.position + 1 : 0);
                  const isCurrent = status.includes('current');
                  const isAns = status.includes('answered') && !isCurrent;
                  const isUnanswered = status === 'unanswered';
                  return (
                    <View
                      key={item.id}
                      style={[
                        styles.numPill,
                        isCurrent && styles.numPillCurrent,
                        isAns && styles.numPillAnswered,
                        isUnanswered && styles.numPillUnanswered,
                      ]}
                    >
                      <Text
                        style={[
                          styles.numPillText,
                          (isCurrent || isAns) && styles.numPillTextLight,
                        ]}
                      >
                        {number}
                      </Text>
                    </View>
                  );
                })}
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );

  return (
    <View style={styles.examShell}>
      {/* Sticky Exam Header matching desktop navy header */}
      <View style={styles.examHeader}>
        <View style={styles.examHeaderRow}>
          <View style={styles.headerBrandLeft}>
            <View style={styles.headerLogoWrap}>
              <Image
                source={logoSource}
                style={styles.headerLogo}
                resizeMode="contain"
              />
            </View>
            <View style={styles.headerTitleCol}>
              <Text style={styles.headerTitle} numberOfLines={1}>
                {examMeta?.examName || student.examName}
              </Text>
              <Text style={styles.headerSub} numberOfLines={1}>
                Question {currentOverallNumber} of {totalQuestions} · {q.subjectName}
              </Text>
            </View>
          </View>

          <View style={styles.headerRightCol}>
            {examSettings.cameraRequired ? (
              <View
                style={[
                  styles.camThumbWrap,
                  (camera.ready || liveKitOwnsCamera) && styles.camThumbOk,
                ]}
              >
                {LiveKitVideoTrack && (localCameraTrackRef || liveKitOwnsCamera) ? (
                  localCameraTrackRef ? (
                    <LiveKitVideoTrack
                      trackRef={localCameraTrackRef}
                      style={styles.camThumbVideo}
                      mirror
                    />
                  ) : (
                    <View style={styles.camThumbFallback}>
                      <Text style={styles.camThumbFallbackText}>📷</Text>
                    </View>
                  )
                ) : camera.permissionGranted && !liveKitOwnsCamera && !LiveKitVideoTrack ? (
                  <CameraView
                    ref={camera.cameraRef}
                    style={styles.camThumbVideo}
                    facing="front"
                    onCameraReady={camera.onCameraReady}
                    onMountError={(e) => camera.onMountError(e?.message)}
                  />
                ) : (
                  <View style={styles.camThumbFallback}>
                    <Text style={styles.camThumbFallbackText}>📷</Text>
                  </View>
                )}
              </View>
            ) : null}
          </View>
        </View>

        <View style={styles.timersBar}>
          {examTimeLeft !== null ? (
            <GTSTExamTimer
              label="Exam remaining"
              seconds={examTimeLeft}
              lowThreshold={60}
              criticalThreshold={FINAL_WARNING_SECONDS}
            />
          ) : null}
          <GTSTExamTimer
            label="Question remaining"
            seconds={timeLeft}
            lowThreshold={10}
            criticalThreshold={FINAL_WARNING_SECONDS}
          />
          <View style={styles.studentMini}>
            <Text style={styles.studentMiniName} numberOfLines={1}>
              {student.name}
            </Text>
            <Text style={styles.studentMiniId} numberOfLines={1}>
              {student.registrationId}
            </Text>
          </View>
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.scrollBody}>
        <View style={styles.examContainer}>
          {/* Banners */}
          {banners.map((banner) => (
            <View
              key={banner.id}
              style={[
                styles.banner,
                banner.type === 'danger' || banner.type === 'offline'
                  ? styles.bannerDanger
                  : styles.bannerInfo,
              ]}
            >
              <Text style={styles.bannerText}>{banner.text}</Text>
              {banner.type !== 'offline' ? (
                <TouchableOpacity onPress={() => dismissBanner(banner.id)}>
                  <Text style={styles.bannerClose}>×</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          ))}

          {/* Invigilator Warning */}
          {adminWarning ? (
            <View style={styles.adminWarnBox}>
              <View style={styles.adminWarnBody}>
                <Text style={styles.adminWarnText}>
                  <Text style={styles.adminWarnBold}>Invigilator Warning:</Text>{' '}
                  {adminWarning.message}
                </Text>
              </View>
              <GTSTButton
                title="Acknowledge"
                size="sm"
                onPress={dismissAdminWarning}
              />
            </View>
          ) : null}

          {saveToastOn ? (
            <View style={styles.saveToast}>
              <Text style={styles.saveToastText}>✓ Answer saved</Text>
            </View>
          ) : null}

          {finalWarningActive || questionWarningActive ? (
            <View style={styles.finalWarnBanner}>
              {finalWarningActive ? (
                <Text style={styles.finalWarnText}>
                  ⚠ Only {examTimeLeft} second{examTimeLeft === 1 ? '' : 's'} remaining in the exam!
                </Text>
              ) : null}
              {questionWarningActive ? (
                <Text style={styles.finalWarnText}>
                  ⚠ Only {timeLeft} second{timeLeft === 1 ? '' : 's'} remaining for this question!
                </Text>
              ) : null}
            </View>
          ) : null}

          {isWide ? (
            <View style={styles.wideGrid}>
              <View style={styles.wideLeft}>{renderSubjectSummaryCards()}</View>
              <View style={styles.wideCenter}>
                <GTSTQuestionCard
                  question={q}
                  currentOverallNumber={currentOverallNumber}
                  totalQuestions={totalQuestions}
                  completedCount={completedCount}
                  progressPercent={progressPercent}
                  selectedIndex={ans.sel}
                  answerDisabled={answerDisabled}
                  isAdvancing={isAdvancing}
                  submitting={submitting}
                  isOnline={isOnline}
                  draftStatus={draftStatus}
                  noAnswerMessage={noAnswerMessage}
                  onSelectOption={selectOption}
                  onClearAnswer={clearResponse}
                  onSkip={() => {
                    void goNext(false);
                  }}
                  onNext={() => {
                    if (ans.sel === null) {
                      setNoAnswerMessage(true);
                    } else {
                      void goNext(false);
                    }
                  }}
                />
              </View>
              <View style={styles.wideRight}>
                <GTSTCard style={styles.sideCard}>
                  <GTSTBottomNavigation
                    onReview={() => setReviewOpen(true)}
                    onSubmit={() => {
                      setSubmitError('');
                      setReviewOpen(false);
                      setSubmitConfirmOpen(true);
                    }}
                    reviewDisabled={submitting}
                    submitDisabled={isAdvancing || submitting || !isOnline}
                  />
                </GTSTCard>
                {renderProctorMonitorCard()}
              </View>
            </View>
          ) : (
            <View style={styles.phoneStack}>
              <GTSTQuestionCard
                question={q}
                currentOverallNumber={currentOverallNumber}
                totalQuestions={totalQuestions}
                completedCount={completedCount}
                progressPercent={progressPercent}
                selectedIndex={ans.sel}
                answerDisabled={answerDisabled}
                isAdvancing={isAdvancing}
                submitting={submitting}
                isOnline={isOnline}
                draftStatus={draftStatus}
                noAnswerMessage={noAnswerMessage}
                onSelectOption={selectOption}
                onClearAnswer={clearResponse}
                onSkip={() => {
                  void goNext(false);
                }}
                onNext={() => {
                  if (ans.sel === null) {
                    setNoAnswerMessage(true);
                  } else {
                    void goNext(false);
                  }
                }}
              />

              <GTSTCard style={styles.sideCard}>
                <GTSTBottomNavigation
                  onReview={() => setReviewOpen(true)}
                  onSubmit={() => {
                    setSubmitError('');
                    setReviewOpen(false);
                    setSubmitConfirmOpen(true);
                  }}
                  reviewDisabled={submitting}
                  submitDisabled={isAdvancing || submitting || !isOnline}
                />
              </GTSTCard>

              {renderSubjectSummaryCards()}
              {renderProctorMonitorCard()}
            </View>
          )}
        </View>
        <GTSTFooter secureMode />
      </ScrollView>

      {/* Violation Modal */}
      {violation ? (
        <GTSTModal visible maxWidth={420}>
          {(() => {
            const details = violationDetails(violation.eventType);
            const isFullscreenExit =
              violation.eventType === 'FULLSCREEN_EXIT' && fullscreenExited;
            return (
              <View style={styles.violationBody}>
                <View style={styles.violationHead}>
                  <View style={styles.iconCircle}>
                    <Text style={styles.iconText}>⚠</Text>
                  </View>
                  <GTSTBadge
                    label={
                      violation.saveState === 'recorded'
                        ? `Violation #${violation.violationNumber} · Recorded`
                        : `Violation #${violation.violationNumber} · Detected`
                    }
                    tone="error"
                  />
                </View>
                <Text style={styles.modalTitle}>{details.title}</Text>
                <Text style={styles.modalDesc}>
                  {violation.eventMessage || details.reason}
                </Text>
                {violation.eventMessage && violation.eventMessage !== details.reason ? (
                  <Text style={styles.violationNote}>{details.reason}</Text>
                ) : null}
                <Text style={styles.violationNote}>
                  {violation.saveState === 'recorded'
                    ? 'This violation has been recorded and will be reviewed by the exam administrator.'
                    : violation.saveState === 'saving'
                      ? 'Saving this warning to the exam record…'
                      : violation.saveState === 'not-recorded'
                        ? 'This activity was detected, but recording is disabled for this check in the exam settings.'
                        : 'The warning is shown, but saving could not be confirmed. It will retry when the connection is restored.'}
                  {queuedViolationCount > 0
                    ? ` (${queuedViolationCount} more warning${queuedViolationCount === 1 ? '' : 's'} waiting)`
                    : ''}
                </Text>
                <GTSTButton
                  title={isFullscreenExit ? 'Return to Full Screen' : 'I Understand'}
                  onPress={() => {
                    if (isFullscreenExit) {
                      void fullscreen.enterFullscreen();
                    }
                    dismissCurrentViolation();
                  }}
                  block
                />
              </View>
            );
          })()}
        </GTSTModal>
      ) : null}

      {/* Invigilator Warning Popup (when no violation modal is blocking it) */}
      {!violation && adminWarning ? (
        <GTSTModal visible maxWidth={420}>
          <View style={styles.violationBody}>
            <View style={styles.violationHead}>
              <View style={styles.iconCircle}>
                <Text style={styles.iconText}>⚠</Text>
              </View>
              <GTSTBadge label="Invigilator Warning" tone="error" />
            </View>
            <Text style={styles.modalTitle}>Message from Exam Invigilator</Text>
            <Text style={styles.modalDesc}>{adminWarning.message}</Text>
            <GTSTButton title="Acknowledge" onPress={dismissAdminWarning} block />
          </View>
        </GTSTModal>
      ) : null}

      {/* Read-Only Review Modal */}
      <GTSTModal
        visible={reviewOpen}
        maxWidth={560}
        onRequestClose={() => setReviewOpen(false)}
      >
        <Text style={styles.modalTitle}>Review Your Answers</Text>
        <Text style={styles.modalDesc}>
          {totalAnswered} of {totalQuestions} answered · {totalUnanswered} unanswered. Questions you have moved past are locked and cannot be reopened.
        </Text>
        <View style={styles.legendRow}>
          <View style={styles.legendItem}>
            <View style={[styles.legendDot, { backgroundColor: COLORS.success }]} />
            <Text style={styles.legendLabel}>Answered</Text>
          </View>
          <View style={styles.legendItem}>
            <View style={[styles.legendDot, { backgroundColor: COLORS.danger }]} />
            <Text style={styles.legendLabel}>Not answered</Text>
          </View>
          <View style={styles.legendItem}>
            <View style={[styles.legendDot, { backgroundColor: COLORS.blue }]} />
            <Text style={styles.legendLabel}>Current</Text>
          </View>
          <View style={styles.legendItem}>
            <View style={[styles.legendDot, { backgroundColor: COLORS.border }]} />
            <Text style={styles.legendLabel}>Not yet reached</Text>
          </View>
        </View>
        <ScrollView style={styles.reviewScroll}>
          {subjectSummary.map((subject) => (
            <View key={subject.key} style={styles.reviewSubjectBlock}>
              <View style={styles.reviewSubjectHead}>
                <Text style={styles.reviewSubjectName}>{subject.name}</Text>
                <Text style={styles.reviewSubjectCount}>
                  {subject.answered} / {subject.total} Answered
                </Text>
              </View>
              {subject.questions.length > 0 ? (
                <View style={styles.subjectNumGrid}>
                  {subject.questions.map((item) => {
                    const status = reviewStatus(item);
                    const number =
                      item.sequenceNumber ??
                      (item.position != null ? item.position + 1 : 0);
                    const isCurrent = status.includes('current');
                    const isAns = status.includes('answered') && !isCurrent;
                    const isUnanswered = status === 'unanswered';
                    return (
                      <View
                        key={item.id}
                        style={[
                          styles.numPill,
                          isCurrent && styles.numPillCurrent,
                          isAns && styles.numPillAnswered,
                          isUnanswered && styles.numPillUnanswered,
                        ]}
                      >
                        <Text
                          style={[
                            styles.numPillText,
                            (isCurrent || isAns) && styles.numPillTextLight,
                          ]}
                        >
                          {number}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </View>
          ))}
        </ScrollView>
        <View style={styles.modalActions}>
          <GTSTButton
            title="Continue Exam"
            variant="secondary"
            onPress={() => setReviewOpen(false)}
            style={styles.modalBtn}
          />
          <GTSTButton
            title="Submit the Exam"
            variant="success"
            disabled={isAdvancing || submitting || !isOnline}
            onPress={() => {
              setSubmitError('');
              setReviewOpen(false);
              setSubmitConfirmOpen(true);
            }}
            style={styles.modalBtn}
          />
        </View>
      </GTSTModal>

      {/* Submit Confirmation Modal */}
      <GTSTModal
        visible={submitConfirmOpen}
        maxWidth={440}
        onRequestClose={() => {
          if (!submitting) setSubmitConfirmOpen(false);
        }}
      >
        <Text style={styles.modalTitle}>Submit Examination?</Text>
        <Text style={styles.modalDesc}>
          You have answered {totalAnswered} of {totalQuestions} questions.
          {totalUnanswered > 0
            ? ` ${totalUnanswered} question${totalUnanswered === 1 ? '' : 's'} will be submitted as unanswered.`
            : ''}{' '}
          Once submitted, you cannot change any answer or return to the exam.
        </Text>
        {submitError ? <Text style={styles.submitErr}>{submitError}</Text> : null}
        <View style={styles.modalActions}>
          <GTSTButton
            title="Cancel"
            variant="secondary"
            disabled={submitting}
            onPress={() => setSubmitConfirmOpen(false)}
            style={styles.modalBtn}
          />
          <GTSTButton
            title={submitting ? 'Submitting…' : 'Confirm Submission'}
            variant="success"
            disabled={submitting || !isOnline}
            loading={submitting}
            onPress={() => {
              void handleSubmitExam();
            }}
            style={styles.modalBtn}
          />
        </View>
      </GTSTModal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: COLORS.bg,
  },
  examShell: {
    flex: 1,
    backgroundColor: COLORS.examBg,
  },
  centerWrap: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: SPACING.base,
  },
  centerCard: {
    width: '100%',
    maxWidth: 480,
    padding: SPACING.xl,
    alignItems: 'center',
    gap: SPACING.md,
  },
  dangerBorder: {
    borderWidth: 2,
    borderColor: COLORS.danger,
  },
  pausedBorder: {
    borderWidth: 2,
    borderColor: COLORS.warning,
  },
  stateTitle: {
    fontSize: 19,
    fontWeight: '700',
    color: COLORS.navy,
    textAlign: 'center',
  },
  stateDesc: {
    fontSize: 14,
    color: COLORS.inkMuted,
    textAlign: 'center',
    lineHeight: 20,
  },
  stateSub: {
    fontSize: 12.5,
    color: COLORS.inkFaint,
    textAlign: 'center',
  },
  examHeader: {
    backgroundColor: COLORS.examHeader,
    paddingHorizontal: SPACING.base,
    paddingTop: SPACING.sm + 2,
    paddingBottom: SPACING.md,
    borderBottomWidth: 3,
    borderBottomColor: COLORS.saffron,
    gap: SPACING.sm,
  },
  examHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: SPACING.sm,
  },
  headerBrandLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.sm + 2,
    flex: 1,
  },
  headerLogoWrap: {
    width: 36,
    height: 36,
    borderRadius: 6,
    backgroundColor: COLORS.white,
    justifyContent: 'center',
    alignItems: 'center',
  },
  headerLogo: {
    width: 32,
    height: 32,
  },
  headerTitleCol: {
    flex: 1,
  },
  headerTitle: {
    color: COLORS.white,
    fontSize: 14.5,
    fontWeight: '700',
  },
  headerSub: {
    color: COLORS.headerSub,
    fontSize: 12,
    marginTop: 1,
  },
  headerRightCol: {
    alignItems: 'flex-end',
  },
  camThumbWrap: {
    width: 68,
    height: 52,
    borderRadius: RADII.sm,
    overflow: 'hidden',
    backgroundColor: '#0b1629',
    borderWidth: 1.5,
    borderColor: COLORS.border,
  },
  camThumbOk: {
    borderColor: COLORS.success,
  },
  camThumbVideo: {
    width: '100%',
    height: '100%',
  },
  camThumbFallback: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  camThumbFallbackText: {
    fontSize: 16,
  },
  timersBar: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: SPACING.sm,
  },
  studentMini: {
    marginLeft: 'auto',
    alignItems: 'flex-end',
    maxWidth: 150,
  },
  studentMiniName: {
    color: COLORS.white,
    fontSize: 12,
    fontWeight: '700',
  },
  studentMiniId: {
    color: COLORS.headerSubLight,
    fontSize: 11,
  },
  scrollBody: {
    flexGrow: 1,
    justifyContent: 'space-between',
  },
  examContainer: {
    width: '100%',
    maxWidth: 1200,
    alignSelf: 'center',
    padding: SPACING.base,
    gap: SPACING.md,
  },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm + 2,
    borderRadius: RADII.md,
    borderWidth: 1,
    gap: SPACING.sm,
  },
  bannerDanger: {
    backgroundColor: COLORS.dangerTint,
    borderColor: COLORS.dangerBorder,
  },
  bannerInfo: {
    backgroundColor: COLORS.blueTint,
    borderColor: COLORS.blueTintBorder,
  },
  bannerText: {
    flex: 1,
    fontSize: 13,
    fontWeight: '600',
    color: COLORS.navy,
  },
  bannerClose: {
    fontSize: 18,
    fontWeight: '700',
    color: COLORS.navy,
    paddingHorizontal: 4,
  },
  adminWarnBox: {
    backgroundColor: '#fef2f2',
    borderWidth: 2,
    borderColor: '#dc2626',
    borderRadius: RADII.base,
    padding: SPACING.md,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: SPACING.sm,
  },
  adminWarnBody: {
    flex: 1,
  },
  adminWarnText: {
    fontSize: 13,
    color: '#991b1b',
  },
  adminWarnBold: {
    fontWeight: '700',
  },
  saveToast: {
    alignSelf: 'center',
    backgroundColor: COLORS.navy,
    paddingHorizontal: SPACING.base,
    paddingVertical: SPACING.xs + 2,
    borderRadius: RADII.pill,
  },
  saveToastText: {
    color: COLORS.white,
    fontSize: 12.5,
    fontWeight: '700',
  },
  finalWarnBanner: {
    backgroundColor: COLORS.dangerTint,
    borderWidth: 1,
    borderColor: COLORS.dangerBorder,
    borderRadius: RADII.md,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    gap: 2,
  },
  finalWarnText: {
    fontSize: 13,
    fontWeight: '700',
    color: COLORS.dangerDark,
    textAlign: 'center',
  },
  wideGrid: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: SPACING.base,
  },
  wideLeft: {
    flex: 0.9,
  },
  wideCenter: {
    flex: 2,
  },
  wideRight: {
    flex: 1,
    gap: SPACING.md,
  },
  phoneStack: {
    gap: SPACING.md,
  },
  sideCard: {
    padding: SPACING.base,
    gap: SPACING.md,
  },
  sideHeading: {
    fontSize: 15,
    fontWeight: '700',
    color: COLORS.navy,
  },
  miniErrBox: {
    backgroundColor: COLORS.dangerTint,
    borderWidth: 1,
    borderColor: COLORS.dangerBorder,
    borderRadius: RADII.sm,
    padding: SPACING.sm,
    gap: SPACING.xs,
  },
  miniErrText: {
    fontSize: 12,
    color: COLORS.dangerDark,
  },
  lowLightHint: {
    fontSize: 12,
    color: COLORS.warning,
  },
  micBlock: {
    gap: SPACING.xs + 2,
  },
  micLabel: {
    fontSize: 12.5,
    fontWeight: '700',
    color: COLORS.ink,
  },
  examMicMeter: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    height: 34,
    backgroundColor: COLORS.bg,
    borderRadius: RADII.sm,
    paddingHorizontal: SPACING.xs,
    paddingVertical: 4,
    gap: 3,
  },
  examMicBar: {
    flex: 1,
    borderRadius: 2,
    backgroundColor: COLORS.border,
  },
  examMicBarActive: {
    backgroundColor: COLORS.success,
  },
  statusSummaryBadge: {
    alignItems: 'stretch',
  },
  secureNote: {
    backgroundColor: COLORS.bg,
    borderRadius: RADII.sm,
    padding: SPACING.sm,
  },
  secureNoteText: {
    fontSize: 11.5,
    color: COLORS.inkMuted,
    lineHeight: 16,
  },
  subjectList: {
    gap: SPACING.sm,
  },
  subjectCard: {
    backgroundColor: COLORS.white,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADII.md,
    padding: SPACING.md,
    gap: SPACING.sm,
  },
  subjectCardActive: {
    borderColor: COLORS.blue,
    borderWidth: 1.5,
  },
  subjectHead: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  subjectName: {
    fontSize: 13.5,
    fontWeight: '700',
    color: COLORS.navy,
  },
  subjectCount: {
    fontSize: 12,
    color: COLORS.inkMuted,
  },
  subjectCountBold: {
    fontWeight: '700',
    color: COLORS.navy,
  },
  subjectTrack: {
    height: 5,
    backgroundColor: COLORS.borderSoft,
    borderRadius: RADII.pill,
    overflow: 'hidden',
  },
  subjectFill: {
    height: '100%',
    backgroundColor: COLORS.blue,
  },
  subjectNumGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 5,
  },
  numPill: {
    minWidth: 26,
    height: 26,
    paddingHorizontal: 5,
    borderRadius: RADII.sm,
    backgroundColor: COLORS.borderSoft,
    justifyContent: 'center',
    alignItems: 'center',
  },
  numPillCurrent: {
    backgroundColor: COLORS.blue,
  },
  numPillAnswered: {
    backgroundColor: COLORS.success,
  },
  numPillUnanswered: {
    backgroundColor: COLORS.dangerTint,
    borderWidth: 1,
    borderColor: COLORS.dangerBorder,
  },
  numPillText: {
    fontSize: 11.5,
    fontWeight: '700',
    color: COLORS.inkMuted,
  },
  numPillTextLight: {
    color: COLORS.white,
  },
  violationBody: {
    gap: SPACING.sm,
  },
  violationHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.sm,
  },
  iconCircle: {
    width: 36,
    height: 36,
    borderRadius: RADII.pill,
    backgroundColor: COLORS.dangerTint,
    justifyContent: 'center',
    alignItems: 'center',
  },
  iconText: {
    fontSize: 18,
    color: COLORS.danger,
  },
  modalTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: COLORS.navy,
    marginBottom: 4,
  },
  modalDesc: {
    fontSize: 13.5,
    color: COLORS.inkMuted,
    lineHeight: 20,
    marginBottom: SPACING.md,
  },
  violationNote: {
    fontSize: 12.5,
    color: COLORS.inkMuted,
    backgroundColor: COLORS.bg,
    padding: SPACING.sm,
    borderRadius: RADII.sm,
    marginBottom: SPACING.sm,
  },
  legendRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: SPACING.md,
    marginBottom: SPACING.md,
  },
  legendItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  legendDot: {
    width: 10,
    height: 10,
    borderRadius: RADII.pill,
  },
  legendLabel: {
    fontSize: 12,
    color: COLORS.inkMuted,
  },
  reviewScroll: {
    maxHeight: 280,
    marginBottom: SPACING.md,
  },
  reviewSubjectBlock: {
    marginBottom: SPACING.md,
    gap: SPACING.xs + 2,
  },
  reviewSubjectHead: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  reviewSubjectName: {
    fontSize: 14,
    fontWeight: '700',
    color: COLORS.navy,
  },
  reviewSubjectCount: {
    fontSize: 12.5,
    color: COLORS.inkMuted,
  },
  submitErr: {
    fontSize: 13,
    color: COLORS.danger,
    marginBottom: SPACING.sm,
  },
  modalActions: {
    flexDirection: 'row',
    gap: SPACING.sm,
  },
  modalBtn: {
    flex: 1,
  },
});
