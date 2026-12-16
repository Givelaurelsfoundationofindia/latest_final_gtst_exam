import { useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { getActiveApiBaseUrl, getToken } from '../services/apiClient';

function resolveSocketBase() {
  const base = getActiveApiBaseUrl();
  if (base && /^https?:\/\//i.test(base)) return base;
  if (typeof window !== 'undefined' && window.location?.origin) return window.location.origin;
  return '';
}

export interface LiveRealtimeFeedItem {
  id: string;
  kind: 'alert' | 'event' | 'action' | 'stream' | 'multiple_session';
  title: string;
  detail?: string;
  severity?: string;
  candidateId?: string;
  timestamp: string;
}

const INVIGILATION_EVENTS = [
  'invigilation:student-joined',
  'invigilation:student-left',
  'invigilation:camera-updated',
  'invigilation:screen-share-started',
  'invigilation:screen-share-stopped',
  'invigilation:media-reconnected',
  'invigilation:connection-quality-updated',
  'invigilation:student-status-updated'
] as const;

export function useAdminProctoringSocket({
  enabled,
  examId,
  onSignal,
  onReconnect
}: {
  enabled: boolean;
  examId: string;
  onSignal?: (kind: string, payload: unknown) => void;
  onReconnect?: () => void;
}) {
  const [socketConnected, setSocketConnected] = useState(false);
  const [liveFeed, setLiveFeed] = useState<LiveRealtimeFeedItem[]>([]);
  const onSignalRef = useRef(onSignal);
  const onReconnectRef = useRef(onReconnect);

  useEffect(() => {
    onSignalRef.current = onSignal;
    onReconnectRef.current = onReconnect;
  }, [onSignal, onReconnect]);

  useEffect(() => {
    const token = getToken();
    if (!enabled || !token) {
      return undefined;
    }

    const origin = resolveSocketBase();
    if (!origin) return undefined;

    let hadConnectedOnce = false;
    const socket = io(`${origin}/proctoring`, {
      path: '/socket.io',
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 1200,
      reconnectionDelayMax: 15000,
      randomizationFactor: 0.3,
      auth: { token, role: 'admin' }
    });

    const pushFeed = (item: LiveRealtimeFeedItem) => {
      setLiveFeed((prev) => [item, ...prev].slice(0, 25));
    };

    socket.on('connect', () => {
      setSocketConnected(true);
      socket.emit('admin:watch_exam', { examId: examId || 'all' });
      if (hadConnectedOnce) {
        onReconnectRef.current?.();
      }
      hadConnectedOnce = true;
    });

    socket.on('disconnect', () => {
      setSocketConnected(false);
    });

    socket.on('proctoring:alert', (payload: Record<string, unknown>) => {
      pushFeed({
        id: String(payload?.id || Date.now()),
        kind: 'alert',
        title: String(payload?.title || 'Security Alert'),
        detail: String(payload?.description || ''),
        severity: String(payload?.severity || 'MEDIUM'),
        candidateId: payload?.candidate_id ? String(payload.candidate_id) : undefined,
        timestamp: String(payload?.created_at || new Date().toISOString())
      });
      onSignalRef.current?.('alert', payload);
    });

    socket.on('proctoring:event', (payload: Record<string, unknown>) => {
      onSignalRef.current?.('event', payload);
    });

    socket.on('proctoring:action', (payload: Record<string, unknown>) => {
      pushFeed({
        id: `${Date.now()}-${Math.random()}`,
        kind: 'action',
        title: `Admin Action: ${String(payload?.actionType || 'ACTION')}`,
        detail: String(payload?.reason || payload?.message || ''),
        severity: payload?.actionType === 'TERMINATE' ? 'CRITICAL' : 'MEDIUM',
        candidateId: payload?.candidateId ? String(payload.candidateId) : undefined,
        timestamp: new Date().toISOString()
      });
      onSignalRef.current?.('action', payload);
    });

    socket.on('proctoring:stream_status', (payload: Record<string, unknown>) => {
      if (['INTERRUPTED', 'DENIED', 'STOPPED'].includes(String(payload?.screenShareStatus || ''))) {
        pushFeed({
          id: `${Date.now()}-${Math.random()}`,
          kind: 'stream',
          title: `Screen Share ${String(payload?.screenShareStatus)}`,
          detail: String(payload?.stopReason || ''),
          severity: payload?.screenShareStatus === 'INTERRUPTED' ? 'HIGH' : 'MEDIUM',
          candidateId: payload?.candidateId ? String(payload.candidateId) : undefined,
          timestamp: String(payload?.timestamp || new Date().toISOString())
        });
      }
      onSignalRef.current?.('stream', payload);
    });

    socket.on('proctoring:multiple_session', (payload: Record<string, unknown>) => {
      pushFeed({
        id: `${Date.now()}-${Math.random()}`,
        kind: 'multiple_session',
        title: 'Multiple Concurrent Exam Tabs Detected',
        detail: `Candidate ${String(payload?.candidateId || '')}`,
        severity: 'HIGH',
        candidateId: payload?.candidateId ? String(payload.candidateId) : undefined,
        timestamp: String(payload?.detectedAt || new Date().toISOString())
      });
      onSignalRef.current?.('multiple_session', payload);
    });

    socket.on('proctoring:sfu_track_update', (payload: Record<string, unknown>) => {
      onSignalRef.current?.('sfu_track_update', payload);
    });

    socket.on('proctoring:audio_call_accepted', (payload: Record<string, unknown>) => {
      onSignalRef.current?.('audio_call_accepted', payload);
    });

    socket.on('proctoring:audio_call_ended', (payload: Record<string, unknown>) => {
      onSignalRef.current?.('audio_call_ended', payload);
    });

    for (const evtName of INVIGILATION_EVENTS) {
      socket.on(evtName, (payload: Record<string, unknown>) => {
        onSignalRef.current?.(evtName, payload);
      });
    }

    return () => {
      socket.disconnect();
      setSocketConnected(false);
    };
  }, [enabled, examId]);

  return { socketConnected, liveFeed };
}
