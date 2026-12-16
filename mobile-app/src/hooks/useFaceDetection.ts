import { useCallback, useEffect, useRef, useState } from 'react';
import { NativeModules } from 'react-native';
import type { CameraView } from 'expo-camera';
import { countFaces, createFaceStabilizer, type FaceState, type RawFaceDetection } from '../utils/faceTracker';
import { monotonicNow } from '../utils/examClock';

const DETECT_INTERVAL_MS = 2500;

export interface UseFaceDetectionResult {
  faceCount: number;
  faceState: FaceState;
  lowLight: boolean;
  modelLoading: boolean;
  modelError: string;
  retry: () => void;
}

/**
 * Native on-device ML Kit face detection backed by `@react-native-ml-kit/face-detection`
 * and stabilized by the exact `countFaces` + `createFaceStabilizer` rules from src/utils/faceTracker.js.
 *
 * When the native ML Kit module is not linked (for example inside Expo Go instead of an
 * Expo Development Build), surfaces an explicit `modelError` rather than faking a pass.
 */
export function useFaceDetection(
  cameraRef: React.RefObject<CameraView | null>,
  active: boolean,
  pausedByCapture = false
): UseFaceDetectionResult {
  const [faceCount, setFaceCount] = useState(0);
  const [faceState, setFaceState] = useState<FaceState>('checking');
  const [lowLight] = useState(false);
  const [modelLoading, setModelLoading] = useState(true);
  const [modelError, setModelError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const busyRef = useRef(false);

  const retry = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!active) {
      setFaceCount(0);
      setFaceState('checking');
      setModelLoading(false);
      setModelError('');
      return undefined;
    }

    const mlKitLinked = Boolean((NativeModules as any)?.FaceDetection);
    if (!mlKitLinked) {
      setModelLoading(false);
      setModelError('On-device face detection is unavailable on this device.');
      return undefined;
    }

    let FaceDetection: { detect: (uri: string, opts?: Record<string, unknown>) => Promise<any[]> } | null = null;
    try {
      FaceDetection = require('@react-native-ml-kit/face-detection').default;
    } catch {
      setModelLoading(false);
      setModelError('Unable to initialize on-device face detection.');
      return undefined;
    }

    let cancelled = false;
    let consecutiveErrors = 0;
    let hadSuccess = false;
    const stabilizer = createFaceStabilizer();
    setModelLoading(false);
    setModelError('');

    const runTick = async () => {
      if (
        cancelled ||
        busyRef.current ||
        pausedByCapture ||
        !cameraRef.current ||
        !FaceDetection
      ) {
        return;
      }
      busyRef.current = true;
      try {
        const photo = await cameraRef.current.takePictureAsync({
          quality: 0.2,
          shutterSound: false,
        });
        if (cancelled || !photo?.uri) return;

        const faces = await FaceDetection.detect(photo.uri, {
          performanceMode: 'fast',
          minFaceSize: 0.08,
        });
        if (cancelled) return;

        hadSuccess = true;
        consecutiveErrors = 0;

        const mapped: RawFaceDetection[] = (faces || []).map((f: any) => ({
          boundingBox: {
            originX: f?.frame?.left ?? 0,
            originY: f?.frame?.top ?? 0,
            width: f?.frame?.width ?? 0,
            height: f?.frame?.height ?? 0,
          },
          categories: [{ score: 0.9 }],
        }));

        const count = countFaces(mapped, photo.width || undefined);
        const stable = stabilizer.push(monotonicNow(), count, { lowLight: false });
        setFaceState(stable.state);
        setFaceCount(stable.count);
      } catch (err) {
        consecutiveErrors += 1;
        // Devices without Google Play Services ML Kit fail repeatedly on detect();
        // surface modelError so SystemCheckScreen can fall back to camera proctoring.
        if (!cancelled && !hadSuccess && consecutiveErrors >= 3) {
          setModelError('On-device face detection is unavailable on this device.');
          cancelled = true;
        }
      } finally {
        busyRef.current = false;
      }
    };

    const initialTimer = setTimeout(() => {
      void runTick();
    }, 800);
    const interval = setInterval(() => {
      void runTick();
    }, DETECT_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearTimeout(initialTimer);
      clearInterval(interval);
      stabilizer.reset();
    };
  }, [active, pausedByCapture, cameraRef, attempt]);

  return { faceCount, faceState, lowLight, modelLoading, modelError, retry };
}

