import { useCallback, useEffect, useRef, useState } from 'react';
import { CameraView, useCameraPermissions } from 'expo-camera';

export interface UseCameraState {
  cameraRef: React.RefObject<CameraView | null>;
  ready: boolean;
  loading: boolean;
  error: string;
  permissionGranted: boolean;
  canAskAgain: boolean;
  onCameraReady: () => void;
  onMountError: (message?: string) => void;
  requestPermission: () => Promise<boolean>;
  capturePhoto: (options?: { quality?: number; shutterSound?: boolean; skipProcessing?: boolean }) => Promise<string | null>;
  retry: () => void;
  stop: () => void;
}

export function useCamera({ enabled = true }: { enabled?: boolean } = {}): UseCameraState {
  const cameraRef = useRef<CameraView | null>(null);
  const [permission, requestCameraPermission] = useCameraPermissions();
  const [cameraMountedReady, setCameraMountedReady] = useState(false);
  const [mountError, setMountError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [requesting, setRequesting] = useState(false);

  const permissionGranted = Boolean(permission?.granted);
  const canAskAgain = permission?.canAskAgain !== false;

  const requestPermission = useCallback(async () => {
    setRequesting(true);
    setMountError('');
    try {
      const res = await requestCameraPermission();
      return Boolean(res?.granted);
    } catch {
      return false;
    } finally {
      setRequesting(false);
    }
  }, [requestCameraPermission]);

  useEffect(() => {
    if (!enabled) {
      setCameraMountedReady(false);
      setMountError('');
      return;
    }
    if (permission && !permission.granted && permission.canAskAgain) {
      void requestPermission();
    }
  }, [enabled, permission?.granted, permission?.canAskAgain, attempt, requestPermission]);

  const onCameraReady = useCallback(() => {
    setCameraMountedReady(true);
    setMountError('');
  }, []);

  const onMountError = useCallback((message?: string) => {
    setCameraMountedReady(false);
    setMountError(
      message || 'The camera could not be started. Close other apps using the camera and tap Retry.'
    );
  }, []);

  const capturePhoto = useCallback(
    async (options?: { quality?: number; shutterSound?: boolean; skipProcessing?: boolean }) => {
      if (!cameraRef.current || !cameraMountedReady) return null;
      const result = await cameraRef.current.takePictureAsync({
        quality: options?.quality ?? 0.85,
        shutterSound: options?.shutterSound ?? true,
        skipProcessing: options?.skipProcessing ?? false,
      });
      return result?.uri || null;
    },
    [cameraMountedReady]
  );

  const retry = useCallback(() => {
    setMountError('');
    setCameraMountedReady(false);
    setAttempt((n) => n + 1);
    if (!permissionGranted) {
      void requestPermission();
    }
  }, [permissionGranted, requestPermission]);

  const stop = useCallback(() => {
    setCameraMountedReady(false);
  }, []);

  let error = mountError;
  if (!error && enabled && permission && !permission.granted && !requesting) {
    error = permission.canAskAgain
      ? 'Camera permission is required. Allow camera access to continue.'
      : 'Camera access is blocked in device settings. Enable camera permission in Settings and tap Retry.';
  }

  const ready = Boolean(enabled && permissionGranted && cameraMountedReady && !error);
  const loading = Boolean(enabled && !ready && !error);

  return {
    cameraRef,
    ready,
    loading,
    error,
    permissionGranted,
    canAskAgain,
    onCameraReady,
    onMountError,
    requestPermission,
    capturePhoto,
    retry,
    stop,
  };
}

