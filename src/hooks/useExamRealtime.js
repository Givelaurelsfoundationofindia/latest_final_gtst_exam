import { useEffect, useRef, useState, useCallback } from 'react';
import { io } from 'socket.io-client';
import { getActiveApiBaseUrl } from '../components/utils/api';
import { fetchStudentControlState } from '../services/examService';

const TAB_STORAGE_KEY = 'gtst_exam_tab_id_v1';

function getTabInstanceId() {
  if (typeof window === 'undefined') return 'ssr';
  try {
    let existing = window.sessionStorage.getItem(TAB_STORAGE_KEY);
    if (!existing) {
      existing = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      window.sessionStorage.setItem(TAB_STORAGE_KEY, existing);
    }
    return existing;
  } catch {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }
}

function resolveSocketBaseUrl() {
  const base = getActiveApiBaseUrl();
  if (base && /^https?:\/\//i.test(base)) return base;
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin;
  }
  return '';
}

/**
 * Connects authenticated students to `/proctoring` Socket.IO plus a resilient
 * REST fallback poll (`/api/exam/session/control-state`) so admin Warn, Pause,
 * Resume, Force-Submit, Terminate, and multiple-session conflict alerts apply
 * immediately without losing offline/reconnect resilience.
 */
export function useExamRealtime({
  enabled,
  token,
  sessionId,
  onWarning,
  onPaused,
  onResumed,
  onForceSubmitted,
  onTerminated,
  onSessionConflict
}) {
  const [socketConnected, setSocketConnected] = useState(false);
  const [pausedState, setPausedState] = useState(null);
  const [terminatedState, setTerminatedState] = useState(null);
  const [adminWarning, setAdminWarning] = useState(null);

  const pausedRef = useRef(false);
  pausedRef.current = Boolean(pausedState);
  const lastWarnIdRef = useRef('');
  const callbacksRef = useRef({
    onWarning,
    onPaused,
    onResumed,
    onForceSubmitted,
    onTerminated,
    onSessionConflict
  });
  callbacksRef.current = {
    onWarning,
    onPaused,
    onResumed,
    onForceSubmitted,
    onTerminated,
    onSessionConflict
  };

  const handleControlSnapshot = useCallback((snapshot) => {
    if (!snapshot) return;
    if (snapshot.latestWarning?.id && snapshot.latestWarning.id !== lastWarnIdRef.current) {
      lastWarnIdRef.current = snapshot.latestWarning.id;
      setAdminWarning(snapshot.latestWarning);
      callbacksRef.current.onWarning?.(snapshot.latestWarning);
    }

    if (snapshot.status === 'PAUSED') {
      const next = {
        reason: snapshot.pauseReason || 'Examination paused by the invigilator.',
        pausedAt: snapshot.pausedAt || null
      };
      setPausedState(next);
      callbacksRef.current.onPaused?.(next);
    } else if (snapshot.status === 'TERMINATED') {
      const next = {
        reason: snapshot.terminationReason || 'Examination terminated by administrator.',
        terminatedAt: snapshot.terminatedAt || null
      };
      setPausedState(null);
      setTerminatedState(next);
      callbacksRef.current.onTerminated?.(next);
    } else if (snapshot.status === 'SUBMITTED') {
      setPausedState(null);
      callbacksRef.current.onForceSubmitted?.(snapshot);
    } else if (snapshot.status === 'IN_PROGRESS' && pausedRef.current) {
      setPausedState(null);
      callbacksRef.current.onResumed?.(snapshot);
    }
  }, []);

  const refreshControlState = useCallback(async () => {
    if (!enabled || !token) return null;
    try {
      const res = await fetchStudentControlState(token);
      handleControlSnapshot(res);
      return res;
    } catch {
      return null;
    }
  }, [enabled, token, handleControlSnapshot]);

  useEffect(() => {
    if (!enabled || !token) {
      setSocketConnected(false);
      return undefined;
    }

    const origin = resolveSocketBaseUrl();
    if (!origin) return undefined;

    const socket = io(`${origin}/proctoring`, {
      path: '/socket.io',
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1500,
      reconnectionDelayMax: 10000,
      auth: {
        token,
        role: 'student',
        tabId: getTabInstanceId(),
        sessionId: sessionId || null
      }
    });

    socket.on('connect', () => {
      setSocketConnected(true);
      if (sessionId) {
        socket.emit('student:bind_session', { sessionId });
      }
      void refreshControlState();
    });

    socket.on('disconnect', () => {
      setSocketConnected(false);
    });

    socket.on('exam:warn', (payload) => {
      const warn = {
        id: payload?.actionId || String(Date.now()),
        message: payload?.message || 'Please follow examination guidelines.',
        issuedBy: payload?.issuedBy || 'Administrator',
        issuedAt: payload?.issuedAt || new Date().toISOString()
      };
      lastWarnIdRef.current = warn.id;
      setAdminWarning(warn);
      callbacksRef.current.onWarning?.(warn);
    });

    socket.on('exam:paused', (payload) => {
      const next = {
        reason: payload?.reason || 'Examination paused by the invigilator.',
        pausedAt: payload?.pausedAt || new Date().toISOString()
      };
      setPausedState(next);
      callbacksRef.current.onPaused?.(next);
    });

    socket.on('exam:resumed', (payload) => {
      setPausedState(null);
      callbacksRef.current.onResumed?.(payload);
    });

    socket.on('exam:force_submitted', (payload) => {
      setPausedState(null);
      callbacksRef.current.onForceSubmitted?.(payload);
    });

    socket.on('exam:terminated', (payload) => {
      const next = {
        reason: payload?.reason || 'Examination terminated by administrator.',
        terminatedAt: payload?.terminatedAt || new Date().toISOString()
      };
      setPausedState(null);
      setTerminatedState(next);
      callbacksRef.current.onTerminated?.(next);
    });

    socket.on('exam:session_conflict', (payload) => {
      callbacksRef.current.onSessionConflict?.(payload);
    });

    return () => {
      socket.disconnect();
      setSocketConnected(false);
    };
  }, [enabled, token, sessionId, refreshControlState]);

  // Fallback status polling (4s while paused for instant resume even if socket is proxied out; 15s during active exam)
  useEffect(() => {
    if (!enabled || !token) return undefined;
    const intervalMs = pausedState ? 4000 : 15000;
    const timer = setInterval(() => {
      void refreshControlState();
    }, intervalMs);
    return () => clearInterval(timer);
  }, [enabled, token, pausedState, refreshControlState]);

  return {
    socketConnected,
    pausedState,
    setPausedState,
    terminatedState,
    setTerminatedState,
    adminWarning,
    dismissAdminWarning: () => setAdminWarning(null),
    refreshControlState
  };
}

