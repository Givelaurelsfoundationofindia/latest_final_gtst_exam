import { useCallback, useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { getActiveApiBaseUrl } from '../services/apiClient';
import { fetchStudentControlState } from '../services/examService';
import { getOrCreateAppInstanceId } from '../store/storage';

export interface AdminWarning {
  id: string;
  message: string;
  issuedBy?: string;
  issuedAt?: string;
}

export interface PausedState {
  reason: string;
  pausedAt: string | null;
}

export interface TerminatedState {
  reason: string;
  terminatedAt: string | null;
}

/**
 * Connects authenticated mobile students to `/proctoring` Socket.IO plus REST fallback poll
 * (`/api/exam/session/control-state`), mirroring src/hooks/useExamRealtime.js.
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
  onSessionConflict,
}: {
  enabled: boolean;
  token: string | null;
  sessionId: string | null;
  onWarning?: (w: AdminWarning) => void;
  onPaused?: (s: PausedState) => void;
  onResumed?: (payload: any) => void;
  onForceSubmitted?: (payload: any) => void;
  onTerminated?: (s: TerminatedState) => void;
  onSessionConflict?: (payload: any) => void;
}) {
  const [socketConnected, setSocketConnected] = useState(false);
  const [pausedState, setPausedState] = useState<PausedState | null>(null);
  const [terminatedState, setTerminatedState] = useState<TerminatedState | null>(null);
  const [adminWarning, setAdminWarning] = useState<AdminWarning | null>(null);

  const pausedRef = useRef(false);
  pausedRef.current = Boolean(pausedState);
  const lastWarnIdRef = useRef('');
  const callbacksRef = useRef({
    onWarning,
    onPaused,
    onResumed,
    onForceSubmitted,
    onTerminated,
    onSessionConflict,
  });
  callbacksRef.current = {
    onWarning,
    onPaused,
    onResumed,
    onForceSubmitted,
    onTerminated,
    onSessionConflict,
  };

  const handleControlSnapshot = useCallback((snapshot: any) => {
    if (!snapshot) return;
    if (snapshot.latestWarning?.id && snapshot.latestWarning.id !== lastWarnIdRef.current) {
      lastWarnIdRef.current = snapshot.latestWarning.id;
      setAdminWarning(snapshot.latestWarning);
      callbacksRef.current.onWarning?.(snapshot.latestWarning);
    }

    if (snapshot.status === 'PAUSED') {
      const next: PausedState = {
        reason: snapshot.pauseReason || 'Examination paused by the invigilator.',
        pausedAt: snapshot.pausedAt || null,
      };
      setPausedState(next);
      callbacksRef.current.onPaused?.(next);
    } else if (snapshot.status === 'TERMINATED') {
      const next: TerminatedState = {
        reason: snapshot.terminationReason || 'Examination terminated by administrator.',
        terminatedAt: snapshot.terminatedAt || null,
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

    const origin = getActiveApiBaseUrl();
    if (!origin || !/^https?:\/\//i.test(origin)) return undefined;

    let socket: ReturnType<typeof io> | null = null;
    let disposed = false;

    void getOrCreateAppInstanceId().then((tabId) => {
      if (disposed) return;
      socket = io(`${origin}/proctoring`, {
        path: '/socket.io',
        transports: ['websocket', 'polling'],
        reconnection: true,
        reconnectionAttempts: Infinity,
        reconnectionDelay: 1500,
        reconnectionDelayMax: 10000,
        auth: {
          token,
          role: 'student',
          tabId,
          sessionId: sessionId || null,
        },
      });

      socket.on('connect', () => {
        setSocketConnected(true);
        if (sessionId) {
          socket?.emit('student:bind_session', { sessionId });
        }
        void refreshControlState();
      });

      socket.on('disconnect', () => {
        setSocketConnected(false);
      });

      socket.on('exam:warn', (payload: any) => {
        const warn: AdminWarning = {
          id: payload?.actionId || String(Date.now()),
          message: payload?.message || 'Please follow examination guidelines.',
          issuedBy: payload?.issuedBy || 'Administrator',
          issuedAt: payload?.issuedAt || new Date().toISOString(),
        };
        lastWarnIdRef.current = warn.id;
        setAdminWarning(warn);
        callbacksRef.current.onWarning?.(warn);
      });

      socket.on('exam:paused', (payload: any) => {
        const next: PausedState = {
          reason: payload?.reason || 'Examination paused by the invigilator.',
          pausedAt: payload?.pausedAt || new Date().toISOString(),
        };
        setPausedState(next);
        callbacksRef.current.onPaused?.(next);
      });

      socket.on('exam:resumed', (payload: any) => {
        setPausedState(null);
        callbacksRef.current.onResumed?.(payload);
      });

      socket.on('exam:force_submitted', (payload: any) => {
        setPausedState(null);
        callbacksRef.current.onForceSubmitted?.(payload);
      });

      socket.on('exam:terminated', (payload: any) => {
        const next: TerminatedState = {
          reason: payload?.reason || 'Examination terminated by administrator.',
          terminatedAt: payload?.terminatedAt || new Date().toISOString(),
        };
        setPausedState(null);
        setTerminatedState(next);
        callbacksRef.current.onTerminated?.(next);
      });

      socket.on('exam:session_conflict', (payload: any) => {
        callbacksRef.current.onSessionConflict?.(payload);
      });
    });

    return () => {
      disposed = true;
      socket?.disconnect();
      setSocketConnected(false);
    };
  }, [enabled, token, sessionId, refreshControlState]);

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
    refreshControlState,
  };
}

