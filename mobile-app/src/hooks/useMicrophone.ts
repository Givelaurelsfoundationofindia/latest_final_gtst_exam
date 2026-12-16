import { useCallback, useEffect, useRef, useState } from 'react';
import { Audio } from 'expo-av';
import { createAudioDbAnalyzer, type MicActivity } from '../utils/audioActivity';
import { monotonicNow } from '../utils/examClock';

const MUTE_GRACE_MS = 2500;
const METERING_INTERVAL_MS = 100;

export interface UseMicrophoneState {
  ready: boolean;
  level: number;
  muted: boolean;
  loading: boolean;
  error: string;
  inputDetected: boolean;
  needsActivation: boolean;
  activity: MicActivity;
  retry: () => void;
  resume: () => Promise<void>;
}

const INITIAL_STATE: Omit<UseMicrophoneState, 'retry' | 'resume'> = {
  ready: false,
  level: 0,
  muted: false,
  loading: false,
  error: '',
  inputDetected: false,
  needsActivation: false,
  activity: 'silence',
};

/**
 * Native microphone metering monitor using expo-av Recording metering (no audio is saved or uploaded).
 * Pipes real dBFS metering samples into `createAudioDbAnalyzer()` from utils/audioActivity.ts.
 */
export function useMicrophone({ enabled = true }: { enabled?: boolean } = {}): UseMicrophoneState {
  const [state, setState] = useState(INITIAL_STATE);
  const [attempt, setAttempt] = useState(0);
  const recordingRef = useRef<Audio.Recording | null>(null);
  const analyzerRef = useRef(createAudioDbAnalyzer());
  const inputDetectedRef = useRef(false);
  const lastAudibleRef = useRef(monotonicNow());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const cleanupRecording = useCallback(async () => {
    const rec = recordingRef.current;
    recordingRef.current = null;
    if (!rec) return;
    try {
      rec.setOnRecordingStatusUpdate(null);
      const status = await rec.getStatusAsync();
      if (status.isRecording) {
        await rec.stopAndUnloadAsync();
      }
    } catch {
      // Ignore cleanup errors on already-unloaded recording.
    }
  }, []);

  const startMonitor = useCallback(async () => {
    await cleanupRecording();
    analyzerRef.current = createAudioDbAnalyzer();
    inputDetectedRef.current = false;
    lastAudibleRef.current = monotonicNow();

    if (!enabled) {
      if (mountedRef.current) setState(INITIAL_STATE);
      return;
    }

    if (mountedRef.current) {
      setState({ ...INITIAL_STATE, loading: true });
    }

    try {
      const perm = await Audio.requestPermissionsAsync();
      if (!mountedRef.current) return;
      if (!perm.granted) {
        setState({
          ...INITIAL_STATE,
          loading: false,
          error:
            perm.canAskAgain === false
              ? 'Microphone access is blocked in device settings. Enable microphone permission in Settings and tap Retry.'
              : 'Microphone access is required. Allow microphone permission and tap Retry.',
        });
        return;
      }

      await Audio.setAudioModeAsync({
        allowsRecordingIOS: true,
        playsInSilentModeIOS: true,
        staysActiveInBackground: false,
      });

      const recordingOptions: Audio.RecordingOptions = {
        ...Audio.RecordingOptionsPresets.LOW_QUALITY,
        isMeteringEnabled: true,
      };

      const { recording } = await Audio.Recording.createAsync(
        recordingOptions,
        (status) => {
          if (!mountedRef.current) return;
          if (!status.canRecord) return;
          const now = monotonicNow();
          const metering = typeof status.metering === 'number' ? status.metering : -100;
          const reading = analyzerRef.current.updateDb(now, metering);
          if (reading.active) lastAudibleRef.current = now;
          if (reading.inputConfirmed) inputDetectedRef.current = true;
          setState({
            ready: true,
            loading: false,
            level: reading.level,
            activity: reading.activity,
            inputDetected: inputDetectedRef.current,
            muted: now - lastAudibleRef.current >= MUTE_GRACE_MS,
            needsActivation: false,
            error: '',
          });
        },
        METERING_INTERVAL_MS
      );

      if (!mountedRef.current) {
        await recording.stopAndUnloadAsync().catch(() => {});
        return;
      }

      recordingRef.current = recording;
      setState((prev) => ({
        ...prev,
        ready: true,
        loading: false,
        needsActivation: false,
        error: '',
      }));
    } catch (err: any) {
      if (!mountedRef.current) return;
      setState({
        ...INITIAL_STATE,
        loading: false,
        error: err?.message || 'Unable to start microphone monitoring. Close other apps using the mic and tap Retry.',
      });
    }
  }, [enabled, cleanupRecording]);

  useEffect(() => {
    void startMonitor();
    return () => {
      void cleanupRecording();
    };
  }, [enabled, attempt, startMonitor, cleanupRecording]);

  const retry = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);

  const resume = useCallback(async () => {
    await startMonitor();
  }, [startMonitor]);

  return { ...state, retry, resume };
}

