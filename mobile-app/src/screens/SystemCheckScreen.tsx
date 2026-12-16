import React, { useEffect, useRef, useState } from 'react';
import {
  Image,
  Platform,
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
import { useSystemCheck } from '../context/SystemCheckContext';
import { useLiveInvigilation } from '../context/LiveInvigilationContext';
import { useFaceDetection } from '../hooks/useFaceDetection';
import { usePreventBackNavigation } from '../hooks/usePreventBackNavigation';
import {
  recordPresence,
  submitSystemCheck,
  uploadSystemCheckScreenshot,
} from '../services/examService';
import { GTSTHeader } from '../components/common/GTSTHeader';
import { GTSTFooter } from '../components/common/GTSTFooter';
import { SecurityChecklistCard } from '../components/common/SecurityChecklistCard';
import { GTSTCard } from '../components/ui/GTSTCard';
import { GTSTButton } from '../components/ui/GTSTButton';
import { GTSTBadge } from '../components/ui/GTSTBadge';
import { GTSTModal } from '../components/ui/GTSTModal';
import { COLORS, RADII, SPACING } from '../theme/tokens';
import type { RootStackParamList } from '../types';

type NavProp = NativeStackNavigationProp<RootStackParamList, 'SystemCheck'>;

const COUNTDOWN_SECONDS = 3;
const PHOTO_UPLOAD_RETRY_DELAYS_MS = [1000, 2000];
const NO_FACE_GRACE_MS = 1200;
const MULTIPLE_FACE_REPEAT_MS = 3000;
const MIC_METER_BARS = 24;

type CheckRowBadgeState = 'skip' | 'checking' | 'waiting' | 'pass' | 'fail';

function StatusBadge({
  state,
  passText = 'Passed',
  failText = 'Failed',
  skipText = 'Not Required',
}: {
  state: CheckRowBadgeState;
  passText?: string;
  failText?: string;
  skipText?: string;
}) {
  if (state === 'skip') {
    return <GTSTBadge label={`— ${skipText}`} tone="success" />;
  }
  if (state === 'checking') {
    return <GTSTBadge label="⏳ Checking…" tone="pending" />;
  }
  if (state === 'waiting') {
    return <GTSTBadge label="Speak to Test" tone="pending" />;
  }
  if (state === 'pass') {
    return <GTSTBadge label={`✓ ${passText}`} tone="success" />;
  }
  return <GTSTBadge label={`✕ ${failText}`} tone="error" />;
}

export function SystemCheckScreen() {
  const navigation = useNavigation<NavProp>();
  usePreventBackNavigation();

  const { width } = useWindowDimensions();
  const { student, token } = useAuth();
  const {
    setCameraReady,
    setMicrophoneReady,
    setFullscreenReady,
    setFaceCount,
    termsAccepted,
    setTermsAccepted,
    completeSystemCheck,
    resetSystemCheck,
    examSettings,
    settingsLoaded,
    camera,
    microphone,
    fullscreen,
  } = useSystemCheck();
  const {
    enabled: liveEnabled,
    configLoaded: liveConfigLoaded,
    screenShareSupported,
    screenSharePreGranted,
    screenShareBusy,
    screenShareError,
    screenShareCapability,
    requestScreenSharePermission,
  } = useLiveInvigilation();

  const [isOnline, setIsOnline] = useState(true);
  useEffect(() => {
    void NetInfo.fetch().then((s) => setIsOnline(s.isConnected !== false));
    const unsub = NetInfo.addEventListener((s) => setIsOnline(s.isConnected !== false));
    return unsub;
  }, []);

  const [capturePhase, setCapturePhase] = useState<
    'idle' | 'preparing' | 'countdown' | 'capturing' | 'uploading' | 'done' | 'failed'
  >('idle');
  const [countdown, setCountdown] = useState(COUNTDOWN_SECONDS);
  const [captureError, setCaptureError] = useState('');
  const [capturedPhotoUri, setCapturedPhotoUri] = useState<string | null>(null);
  const [screenshotGateSatisfied, setScreenshotGateSatisfied] = useState(false);

  const captureBusy =
    capturePhase === 'preparing' ||
    capturePhase === 'countdown' ||
    capturePhase === 'capturing' ||
    capturePhase === 'uploading';

  const face = useFaceDetection(
    camera.cameraRef,
    camera.ready && examSettings.faceDetectionEnabled,
    captureBusy
  );

  const [popupError, setPopupError] = useState<'none' | 'multiple' | null>(null);
  const [popupDismissed, setPopupDismissed] = useState(false);
  const noFaceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const screenshotStateRef = useRef<'idle' | 'done'>('idle');
  const captureRunningRef = useRef(false);
  const captureRunIdRef = useRef(0);
  const mountedRef = useRef(false);
  const captureTimersRef = useRef(new Set<ReturnType<typeof setTimeout>>());

  useEffect(() => {
    mountedRef.current = true;
    const timers = captureTimersRef.current;
    return () => {
      mountedRef.current = false;
      captureRunIdRef.current += 1;
      timers.forEach((id) => clearTimeout(id));
      timers.clear();
    };
  }, []);

  const captureWait = (ms: number) =>
    new Promise<void>((resolve) => {
      const id = setTimeout(() => {
        captureTimersRef.current.delete(id);
        resolve();
      }, ms);
      captureTimersRef.current.add(id);
    });

  // Presence ping for Admin > Live Students.
  useEffect(() => {
    if (!student || !token) return undefined;
    recordPresence(token, 'SYSTEM_CHECK').catch(() => {});
    const interval = setInterval(() => {
      recordPresence(token, 'SYSTEM_CHECK').catch(() => {});
    }, 10000);
    return () => clearInterval(interval);
  }, [student, token]);

  useEffect(() => {
    setCameraReady(camera.ready);
  }, [camera.ready, setCameraReady]);

  useEffect(() => {
    setMicrophoneReady(microphone.ready && microphone.inputDetected);
  }, [microphone.ready, microphone.inputDetected, setMicrophoneReady]);

  useEffect(() => {
    setFullscreenReady(fullscreen.isFullscreen);
  }, [fullscreen.isFullscreen, setFullscreenReady]);

  useEffect(() => {
    setFaceCount(face.faceCount);
  }, [face.faceCount, setFaceCount]);

  const faceCheckActive = camera.ready && !face.modelLoading && !face.modelError;
  const faceState = faceCheckActive ? face.faceState : 'checking';

  useEffect(() => {
    if (noFaceTimerRef.current) {
      clearTimeout(noFaceTimerRef.current);
      noFaceTimerRef.current = null;
    }

    if (faceState === 'multiple') {
      setPopupError('multiple');
      setPopupDismissed(false);
      return undefined;
    }

    if (faceState === 'none') {
      noFaceTimerRef.current = setTimeout(() => {
        setPopupError('none');
        setPopupDismissed(false);
      }, NO_FACE_GRACE_MS);
      return () => {
        if (noFaceTimerRef.current) clearTimeout(noFaceTimerRef.current);
      };
    }

    setPopupError(null);
    return undefined;
  }, [faceState]);

  useEffect(() => {
    if (!popupDismissed || popupError !== 'multiple') return undefined;
    const timer = setTimeout(() => setPopupDismissed(false), MULTIPLE_FACE_REPEAT_MS);
    return () => clearTimeout(timer);
  }, [popupDismissed, popupError]);

  const faceUnavailableOnDevice =
    examSettings.faceDetectionEnabled &&
    camera.ready &&
    !face.modelLoading &&
    Boolean(face.modelError);
  const faceRequired = examSettings.faceDetectionEnabled && !faceUnavailableOnDevice;
  const faceReady = faceState === 'single';
  const micReady = microphone.ready && microphone.inputDetected;

  const isMobileBrowser = screenShareCapability?.monitoringPlatform === 'MOBILE_BROWSER';
  const fullscreenRequired =
    settingsLoaded && examSettings.fullscreenRequired && fullscreen.supported;
  const screenShareRequired =
    settingsLoaded &&
    liveConfigLoaded &&
    liveEnabled &&
    screenShareSupported &&
    !isMobileBrowser;

  const requiredChecks = [
    { required: examSettings.cameraRequired, ok: camera.ready },
    { required: examSettings.microphoneRequired, ok: micReady },
    { required: fullscreenRequired, ok: fullscreen.isFullscreen },
    { required: faceRequired, ok: faceReady },
    { required: screenShareRequired, ok: screenSharePreGranted },
  ].filter((c) => c.required);

  const allChecksPass =
    settingsLoaded && liveConfigLoaded && requiredChecks.every((c) => c.ok);
  const passedCount = requiredChecks.filter((c) => c.ok).length;
  const totalRequiredChecks = requiredChecks.length;
  const canProceed = allChecksPass && termsAccepted && screenshotGateSatisfied;

  const uploadCheckInPhoto = async (photoUri: string, isStale: () => boolean) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const result = await uploadSystemCheckScreenshot(token!, photoUri);
        if (result?.success && result.captured === true) return result;
        throw new Error(
          result?.applicable === false
            ? 'Photo could not be saved because no active exam is linked to your class. Please contact the exam administrator.'
            : 'Photo could not be saved. Please try again.'
        );
      } catch (err) {
        const delay = PHOTO_UPLOAD_RETRY_DELAYS_MS[attempt];
        if (delay === undefined) {
          throw err;
        }
        await captureWait(delay);
        if (isStale()) return null;
      }
    }
  };

  const runPhotoCapture = async () => {
    if (captureRunningRef.current || !token) return;
    captureRunningRef.current = true;
    const runId = ++captureRunIdRef.current;
    const isStale = () => !mountedRef.current || captureRunIdRef.current !== runId;

    screenshotStateRef.current = 'idle';
    setScreenshotGateSatisfied(false);
    setCaptureError('');
    setCapturedPhotoUri(null);
    setCapturePhase('preparing');

    try {
      if (!camera.ready) {
        throw new Error(
          camera.error
            ? `Camera is not ready. ${camera.error}`
            : 'Camera is not ready. Please try again.'
        );
      }

      setCapturePhase('countdown');
      for (let n = COUNTDOWN_SECONDS; n > 0; n -= 1) {
        setCountdown(n);
        await captureWait(1000);
        if (isStale()) return;
      }

      setCapturePhase('capturing');
      const uri = await camera.capturePhoto({ quality: 0.85, shutterSound: true });
      if (isStale()) return;
      if (!uri) {
        throw new Error('Photo capture failed. Please try again.');
      }

      setCapturedPhotoUri(uri);
      setCapturePhase('uploading');
      const result = await uploadCheckInPhoto(uri, isStale);
      if (!result || isStale()) return;

      screenshotStateRef.current = 'done';
      setScreenshotGateSatisfied(true);
      setTermsAccepted(true);
      setCapturePhase('done');
    } catch (error) {
      if (isStale()) return;
      setCapturedPhotoUri(null);
      setCaptureError(
        error instanceof Error
          ? error.message
          : 'Could not capture a valid camera frame. Please try again.'
      );
      setCapturePhase('failed');
    } finally {
      if (captureRunIdRef.current === runId) captureRunningRef.current = false;
    }
  };

  const handleAcceptTerms = () => {
    if (!allChecksPass || termsAccepted || captureRunningRef.current) return;
    if (!examSettings.photoCaptureEnabled) {
      screenshotStateRef.current = 'done';
      setScreenshotGateSatisfied(true);
      setTermsAccepted(true);
      return;
    }
    void runPhotoCapture();
  };

  const [startPending, setStartPending] = useState(false);
  const [startError, setStartError] = useState('');

  const handleStartExam = async () => {
    if (!canProceed || screenshotStateRef.current !== 'done' || startPending || !token) {
      return;
    }
    setStartPending(true);
    setStartError('');
    try {
      await submitSystemCheck(token, {
        camera: camera.ready,
        microphone: micReady,
        fullscreen: fullscreen.isFullscreen,
        fullscreenSupported: Boolean(fullscreen.supported),
        face: faceReady,
        faceSupported: !faceUnavailableOnDevice,
        screenShare: screenSharePreGranted,
        screenShareSupported: Boolean(screenShareSupported && !isMobileBrowser),
      });
      completeSystemCheck();
      navigation.reset({ index: 0, routes: [{ name: 'ExamProctoringRules' }] });
    } catch (error: any) {
      if (!mountedRef.current) return;
      if (error?.data?.code === 'CHECK_IN_PHOTO_REQUIRED') {
        screenshotStateRef.current = 'idle';
        setScreenshotGateSatisfied(false);
        setTermsAccepted(false);
        setCapturedPhotoUri(null);
        setCapturePhase('idle');
      } else if (error?.data?.code === 'PREFLIGHT_REQUIRED') {
        resetSystemCheck();
      }
      setStartError(
        error instanceof Error
          ? error.message
          : 'Unable to confirm your system check. Please try again.'
      );
    } finally {
      if (mountedRef.current) setStartPending(false);
    }
  };

  const cameraState: CheckRowBadgeState =
    !settingsLoaded || camera.loading
      ? 'checking'
      : !examSettings.cameraRequired
        ? 'skip'
        : camera.ready
          ? 'pass'
          : 'fail';
  const micState: CheckRowBadgeState = !settingsLoaded
    ? 'checking'
    : !examSettings.microphoneRequired
      ? 'skip'
      : microphone.loading
        ? 'checking'
        : micReady
          ? 'pass'
          : microphone.ready || microphone.needsActivation
            ? 'waiting'
            : 'fail';
  const micFailText = microphone.error ? 'Unavailable' : 'No Audio Input';
  const fullscreenState: CheckRowBadgeState = !fullscreenRequired
    ? 'skip'
    : fullscreen.isFullscreen
      ? 'pass'
      : 'fail';
  const screenShareState: CheckRowBadgeState = !liveConfigLoaded
    ? 'checking'
    : !liveEnabled || !screenShareSupported
      ? 'skip'
      : screenSharePreGranted
        ? 'pass'
        : isMobileBrowser
          ? 'skip'
          : 'fail';

  const faceBlockedByCamera = cameraState === 'fail';
  const faceRowState: CheckRowBadgeState = !examSettings.faceDetectionEnabled
    ? 'skip'
    : faceBlockedByCamera
      ? 'fail'
      : faceUnavailableOnDevice
        ? 'skip'
        : face.modelError
          ? 'fail'
          : faceState === 'checking' || face.modelLoading
            ? 'checking'
            : faceReady
              ? 'pass'
              : 'fail';
  const faceFailText = faceBlockedByCamera
    ? 'Camera Unavailable'
    : face.modelError
      ? 'Unavailable'
      : faceState === 'multiple'
        ? 'Multiple Faces'
        : 'No Face Detected';

  const showPopup = Boolean(popupError) && !popupDismissed;
  const popupContent =
    popupError === 'multiple'
      ? {
          title: 'Multiple Faces Detected',
          message:
            'Multiple faces detected. Please ensure only one person is visible in the camera.',
        }
      : {
          title: 'No Face Detected',
          message:
            'No face detected. Please position yourself in front of the camera.',
        };

  if (!student) return null;

  const isWide = width >= 860;

  return (
    <View style={styles.root}>
      <GTSTHeader />
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.wrap}>
          <View style={styles.head}>
            <Text style={styles.title}>System Requirements Check</Text>
            <Text style={styles.subtitle}>
              We need to verify the enabled system requirements before your exam can begin.
            </Text>
          </View>

          <View style={[styles.layout, isWide && styles.layoutWide]}>
            {/* Left column: System Checks + Microphone Meter */}
            <View style={[styles.col, isWide && styles.colLeft]}>
              <GTSTCard style={styles.card}>
                <Text style={styles.cardTitle}>System Checks</Text>

                {/* Camera */}
                <View style={styles.checkRow}>
                  <View style={styles.checkRowHead}>
                    <Text style={styles.checkTitle}>📷 Camera Access</Text>
                    <StatusBadge state={cameraState} passText="Active" failText="Blocked" />
                  </View>
                  {camera.error ? (
                    <View style={styles.inlineErrRow}>
                      <Text style={styles.errHint}>{camera.error}</Text>
                      <TouchableOpacity onPress={camera.retry}>
                        <Text style={styles.linkText}>Retry</Text>
                      </TouchableOpacity>
                    </View>
                  ) : null}
                </View>

                {/* Microphone */}
                <View style={styles.checkRow}>
                  <View style={styles.checkRowHead}>
                    <Text style={styles.checkTitle}>🎤 Microphone</Text>
                    <StatusBadge
                      state={micState}
                      passText="Sound Detected"
                      failText={micFailText}
                    />
                  </View>
                  {microphone.error ? (
                    <View style={styles.inlineErrRow}>
                      <Text style={styles.errHint}>{microphone.error}</Text>
                      <TouchableOpacity onPress={microphone.retry}>
                        <Text style={styles.linkText}>Retry</Text>
                      </TouchableOpacity>
                    </View>
                  ) : examSettings.microphoneRequired && settingsLoaded && !micReady ? (
                    <Text style={styles.hint}>
                      {microphone.loading
                        ? 'Allow microphone access when your device asks.'
                        : microphone.needsActivation
                          ? 'Tap Start Microphone Test below to enable audio measurement.'
                          : 'Speak for a moment to confirm your microphone receives sound.'}
                    </Text>
                  ) : null}
                </View>

                {/* Fullscreen */}
                <View style={styles.checkRow}>
                  <View style={styles.checkRowHead}>
                    <Text style={styles.checkTitle}>🖥️ Fullscreen Mode</Text>
                    <StatusBadge
                      state={fullscreenState}
                      passText="Enabled"
                      failText="Not Active"
                      skipText={
                        settingsLoaded &&
                        examSettings.fullscreenRequired &&
                        !fullscreen.supported
                          ? 'Unsupported'
                          : 'Not Required'
                      }
                    />
                  </View>
                  {settingsLoaded && examSettings.fullscreenRequired && !fullscreen.supported ? (
                    <Text style={styles.hint}>
                      Fullscreen mode is not supported on this device — app visibility and focus monitoring remain active.
                    </Text>
                  ) : fullscreenRequired && !fullscreen.isFullscreen ? (
                    <View style={styles.subAction}>
                      <Text style={styles.hint}>
                        The exam must be taken in fullscreen mode.
                      </Text>
                      <GTSTButton
                        title="Enter Fullscreen"
                        onPress={() => {
                          void fullscreen.enterFullscreen();
                        }}
                        size="sm"
                        style={styles.smallBtn}
                      />
                    </View>
                  ) : null}
                </View>

                {/* Face Recognition */}
                <View style={styles.checkRow}>
                  <View style={styles.checkRowHead}>
                    <Text style={styles.checkTitle}>🙂 Face Recognition</Text>
                    <StatusBadge
                      state={faceRowState}
                      passText="Face Detected"
                      failText={faceFailText}
                      skipText={faceUnavailableOnDevice ? 'Camera Active' : 'Not Required'}
                    />
                  </View>
                  <Text
                    style={[
                      styles.hint,
                      face.modelError && !faceBlockedByCamera && !faceUnavailableOnDevice
                        ? styles.errHint
                        : null,
                    ]}
                  >
                    {!examSettings.faceDetectionEnabled
                      ? 'Not Required'
                      : faceBlockedByCamera
                        ? 'Face recognition needs a working camera. Fix Camera Access above, then it will run automatically.'
                        : faceUnavailableOnDevice
                          ? 'On-device face detection is unavailable on this device. Live camera proctoring and check-in photo remain active.'
                          : face.modelError
                            ? face.modelError
                            : faceState === 'checking' || face.modelLoading
                              ? 'Starting face detection…'
                              : face.lowLight
                                ? 'Low light — face a window or turn on a lamp so your face is clearly visible. Exactly one face must be visible at all times.'
                                : 'Exactly one face must be visible at all times.'}
                  </Text>
                  {face.modelError && !faceBlockedByCamera ? (
                    <TouchableOpacity onPress={face.retry} style={styles.retryLinkWrap}>
                      <Text style={styles.linkText}>Retry</Text>
                    </TouchableOpacity>
                  ) : null}
                </View>

                {/* Screen Sharing */}
                <View style={[styles.checkRow, styles.checkRowLast]}>
                  <View style={styles.checkRowHead}>
                    <Text style={styles.checkTitle}>🖥️ Screen Sharing</Text>
                    <StatusBadge
                      state={screenShareState}
                      passText="Shared"
                      failText="Required"
                      skipText={
                        liveEnabled && !screenShareSupported
                          ? 'Mobile N/A'
                          : isMobileBrowser
                            ? 'Mobile Optional'
                            : 'Not Required'
                      }
                    />
                  </View>
                  {!liveConfigLoaded ? (
                    <Text style={styles.hint}>Checking live screen-sharing policy…</Text>
                  ) : !liveEnabled ? (
                    <Text style={styles.hint}>Not Required</Text>
                  ) : !screenShareSupported ? (
                    <Text style={styles.hint}>
                      {screenShareCapability?.reason ||
                        'Screen sharing is unavailable on this device. Camera proctoring remains active.'}
                    </Text>
                  ) : screenSharePreGranted ? (
                    <Text style={styles.hint}>
                      Screen share permission granted. Keep sharing active throughout the exam.
                    </Text>
                  ) : (
                    <View style={styles.subAction}>
                      <Text style={[styles.hint, screenShareError ? styles.errHint : null]}>
                        {screenShareError ||
                          'Screen sharing permission is required alongside camera & microphone before you can start the exam.'}
                      </Text>
                      <GTSTButton
                        title={
                          screenShareBusy
                            ? 'Waiting for permission…'
                            : screenShareError
                              ? 'Retry Screen Share'
                              : 'Allow Screen Share'
                        }
                        onPress={() => {
                          void requestScreenSharePermission();
                        }}
                        disabled={screenShareBusy}
                        size="sm"
                        style={styles.smallBtn}
                      />
                    </View>
                  )}
                </View>
              </GTSTCard>

              {/* Microphone Level Meter */}
              <GTSTCard style={styles.card}>
                <View style={styles.cardHead}>
                  <Text style={styles.cardTitle}>🎤 Microphone Level</Text>
                  <StatusBadge
                    state={micState}
                    passText="Test Passed"
                    failText={micFailText}
                  />
                </View>

                <View style={styles.micMeter} accessibilityLabel="Microphone input level">
                  {Array.from({ length: MIC_METER_BARS }).map((_, i) => {
                    const threshold = ((i + 1) / MIC_METER_BARS) * 100;
                    const active = microphone.ready && microphone.level >= threshold;
                    return (
                      <View
                        key={i}
                        style={[
                          styles.micBar,
                          active && styles.micBarActive,
                          { height: 10 + (i / MIC_METER_BARS) * 38 },
                        ]}
                      />
                    );
                  })}
                </View>

                {!settingsLoaded ? (
                  <Text style={styles.hint}>Loading exam requirements…</Text>
                ) : !examSettings.microphoneRequired ? (
                  <Text style={styles.hint}>Not Required</Text>
                ) : microphone.needsActivation ? (
                  <View style={styles.subAction}>
                    <Text style={styles.hint}>
                      Tap below to start the audio test, then speak normally.
                    </Text>
                    <GTSTButton
                      title="Start Microphone Test"
                      onPress={() => {
                        void microphone.resume();
                      }}
                      size="sm"
                      style={styles.smallBtn}
                    />
                  </View>
                ) : microphone.error ? (
                  <View style={styles.errorBox}>
                    <Text style={styles.errHint}>{microphone.error}</Text>
                    <GTSTButton
                      title="Retry Microphone Access"
                      onPress={microphone.retry}
                      size="sm"
                      style={styles.smallBtn}
                    />
                  </View>
                ) : micReady ? (
                  <Text style={styles.hint}>Sound detected. Your microphone test passed.</Text>
                ) : microphone.loading ? (
                  <Text style={styles.hint}>Waiting for microphone permission…</Text>
                ) : microphone.ready && microphone.activity === 'no-signal' ? (
                  <View style={styles.subAction}>
                    <Text style={styles.errHint}>
                      Your microphone is sending no sound at all. Check device mute settings, then speak normally.
                    </Text>
                    <GTSTButton
                      title="Retry Microphone Access"
                      onPress={microphone.retry}
                      size="sm"
                      style={styles.smallBtn}
                    />
                  </View>
                ) : microphone.muted || !microphone.ready ? (
                  <View style={styles.subAction}>
                    <Text style={styles.errHint}>
                      No sound detected yet. Speak normally — even a soft voice is enough. If the bars still don't move, check your microphone settings.
                    </Text>
                    <GTSTButton
                      title="Retry Microphone Access"
                      onPress={microphone.retry}
                      size="sm"
                      style={styles.smallBtn}
                    />
                  </View>
                ) : (
                  <Text style={styles.hint}>
                    Speak for a moment — the bars should move with your voice. You can continue once sound is detected.
                  </Text>
                )}
              </GTSTCard>
            </View>

            {/* Right column: Live Camera Preview & Terms + Check-in Photo */}
            <View style={[styles.col, isWide && styles.colRight]}>
              <GTSTCard style={styles.card}>
                <View style={styles.cardHead}>
                  <Text style={styles.cardTitle}>📷 Live Camera Preview</Text>
                  <StatusBadge state={cameraState} passText="Active" failText="Blocked" />
                </View>

                <View
                  style={[
                    styles.cameraBox,
                    camera.ready && (faceReady ? styles.cameraFaceOk : styles.cameraFaceMissing),
                  ]}
                >
                  {camera.permissionGranted ? (
                    <CameraView
                      ref={camera.cameraRef}
                      style={styles.cameraView}
                      facing="front"
                      onCameraReady={camera.onCameraReady}
                      onMountError={(e) => camera.onMountError(e?.message)}
                    />
                  ) : (
                    <View style={styles.cameraPlaceholder}>
                      <Text style={styles.cameraPlaceholderText}>
                        {camera.loading ? 'Requesting camera permission…' : 'Camera unavailable'}
                      </Text>
                    </View>
                  )}

                  {captureBusy && capturePhase !== 'uploading' ? (
                    <View style={styles.captureOverlay}>
                      {capturePhase === 'countdown' ? (
                        <>
                          <Text style={styles.countdownNum}>{countdown}</Text>
                          <Text style={styles.countdownLabel}>
                            Look at the camera — taking your photo
                          </Text>
                        </>
                      ) : (
                        <Text style={styles.countdownLabel}>
                          {capturePhase === 'preparing' ? 'Preparing camera…' : 'Capturing…'}
                        </Text>
                      )}
                    </View>
                  ) : null}

                  {capturedPhotoUri &&
                  (capturePhase === 'uploading' || capturePhase === 'done') ? (
                    <>
                      <Image
                        source={{ uri: capturedPhotoUri }}
                        style={styles.capturedPhoto}
                        resizeMode="cover"
                      />
                      <View style={styles.photoTag}>
                        <Text style={styles.photoTagText}>
                          {capturePhase === 'uploading'
                            ? '⏳ Saving photo…'
                            : '✓ Photo captured'}
                        </Text>
                      </View>
                    </>
                  ) : null}

                  {camera.ready ? (
                    <View
                      style={[
                        styles.faceBadge,
                        faceUnavailableOnDevice || !examSettings.faceDetectionEnabled
                          ? styles.faceBadgeOk
                          : faceState === 'single'
                            ? styles.faceBadgeOk
                            : faceState === 'checking'
                              ? styles.faceBadgeChecking
                              : styles.faceBadgeFail,
                      ]}
                    >
                      <Text style={styles.faceBadgeText}>
                        {faceUnavailableOnDevice || !examSettings.faceDetectionEnabled
                          ? '✓ Camera Active'
                          : faceState === 'checking'
                            ? 'Loading face detection…'
                            : faceState === 'single'
                              ? '✓ Face Detected'
                              : faceState === 'none'
                                ? '⚠ No Face Detected'
                                : faceState === 'multiple'
                                  ? '⚠ Multiple Faces Detected'
                                  : 'Camera Active'}
                      </Text>
                    </View>
                  ) : null}
                </View>

                {camera.error ? (
                  <View style={styles.errorBox}>
                    <Text style={styles.errHint}>{camera.error}</Text>
                    <GTSTButton
                      title="Retry Camera Access"
                      onPress={camera.retry}
                      size="sm"
                      style={styles.smallBtn}
                    />
                  </View>
                ) : (
                  <Text style={styles.hint}>
                    Stay clearly visible and well-lit. This preview stays on throughout verification.
                  </Text>
                )}
              </GTSTCard>

              <GTSTCard style={styles.card}>
                <View style={styles.cardHead}>
                  <Text style={styles.cardTitle}>📄 Terms & Conditions</Text>
                  {termsAccepted ? <GTSTBadge label="✓ Accepted" tone="success" /> : null}
                </View>
                <Text style={styles.hint}>
                  By accepting, you confirm you will follow the examination rules for the full duration.{' '}
                  {examSettings.photoCaptureEnabled
                    ? 'When you tap I Agree, a 3-second countdown starts and your check-in photo is taken from your camera.'
                    : 'Check-in photo capture is disabled by the exam administrator.'}
                </Text>

                <GTSTButton
                  title={
                    !examSettings.photoCaptureEnabled
                      ? termsAccepted
                        ? '✓ Agreed'
                        : 'I Agree'
                      : capturePhase === 'preparing'
                        ? 'Preparing camera…'
                        : capturePhase === 'countdown'
                          ? `Taking photo in ${countdown}…`
                          : capturePhase === 'capturing'
                            ? 'Capturing photo…'
                            : capturePhase === 'uploading'
                              ? 'Saving check-in photo…'
                              : termsAccepted && screenshotGateSatisfied
                                ? '✓ Agreed & Photo Saved'
                                : 'I Agree & Take Check-in Photo'
                  }
                  onPress={handleAcceptTerms}
                  disabled={!allChecksPass || termsAccepted || captureBusy}
                  block
                  style={styles.agreeBtn}
                />

                {capturePhase === 'failed' && captureError ? (
                  <View style={styles.errorBox}>
                    <Text style={styles.errHint}>{captureError}</Text>
                    <GTSTButton
                      title="Retry Capture"
                      onPress={handleAcceptTerms}
                      disabled={!allChecksPass}
                      size="sm"
                      style={styles.smallBtn}
                    />
                    {!allChecksPass ? (
                      <Text style={styles.hint}>Complete all system checks above to retry.</Text>
                    ) : null}
                  </View>
                ) : !allChecksPass && !captureBusy ? (
                  <Text style={styles.hint}>Complete all system checks above to enable this.</Text>
                ) : (
                  <Text style={styles.hint}>
                    {capturePhase === 'uploading'
                      ? '⏳ Saving check-in photo…'
                      : termsAccepted && screenshotGateSatisfied
                        ? '✓ Check-in photo saved'
                        : ''}
                  </Text>
                )}
              </GTSTCard>
            </View>
          </View>

          <View style={[styles.summaryBar, allChecksPass && styles.summaryBarReady]}>
            <Text style={[styles.summaryText, allChecksPass && styles.summaryTextReady]}>
              {!allChecksPass
                ? `${passedCount} of ${totalRequiredChecks} checks passed`
                : captureBusy
                  ? '✓ All system checks passed — taking your check-in photo…'
                  : !termsAccepted
                    ? '✓ All system checks passed — accept Terms & Conditions below to continue'
                    : '✓ All system checks passed'}
            </Text>
          </View>

          <SecurityChecklistCard
            examSettings={examSettings}
            cameraReady={camera.ready}
            micReady={micReady}
            fullscreenReady={!fullscreenRequired || fullscreenState === 'pass'}
            fullscreenSupported={fullscreen.supported}
            isOnline={isOnline}
            liveEnabled={liveEnabled}
            screenSharePreGranted={screenSharePreGranted}
          />

          <View style={styles.actionsWrap}>
            <GTSTButton
              title={
                !allChecksPass
                  ? 'Complete All Checks to Continue'
                  : captureBusy
                    ? 'Taking Check-in Photo…'
                    : !termsAccepted
                      ? 'Accept Terms & Conditions to Continue'
                      : startPending
                        ? 'Confirming…'
                        : 'Start Exam →'
              }
              onPress={() => {
                void handleStartExam();
              }}
              variant="success"
              size="lg"
              block
              disabled={!canProceed || startPending}
              loading={startPending}
            />
            {startError ? (
              <Text style={styles.startError}>{startError}</Text>
            ) : null}
          </View>
        </View>
        <GTSTFooter />
      </ScrollView>

      <GTSTModal visible={showPopup} maxWidth={400}>
        <View style={styles.popupBody}>
          <View style={styles.iconCircle}>
            <Text style={styles.iconText}>⚠</Text>
          </View>
          <Text style={styles.popupTitle}>{popupContent.title}</Text>
          <Text style={styles.popupMsg}>{popupContent.message}</Text>
          <GTSTButton title="OK" onPress={() => setPopupDismissed(true)} block />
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
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'space-between',
  },
  wrap: {
    width: '100%',
    maxWidth: 1120,
    alignSelf: 'center',
    paddingHorizontal: SPACING.base,
    paddingVertical: SPACING.lg,
    gap: SPACING.base,
  },
  head: {
    marginBottom: SPACING.xs,
  },
  title: {
    fontSize: 22,
    fontWeight: '700',
    color: COLORS.navy,
    marginBottom: 4,
  },
  subtitle: {
    fontSize: 13.5,
    color: COLORS.inkMuted,
  },
  layout: {
    gap: SPACING.base,
  },
  layoutWide: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  col: {
    gap: SPACING.base,
  },
  colLeft: {
    flex: 1,
  },
  colRight: {
    flex: 1,
  },
  card: {
    padding: SPACING.base,
  },
  cardHead: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: SPACING.md,
  },
  cardTitle: {
    fontSize: 15.5,
    fontWeight: '700',
    color: COLORS.navy,
    marginBottom: 4,
  },
  checkRow: {
    paddingVertical: SPACING.md,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.borderSoft,
  },
  checkRowLast: {
    borderBottomWidth: 0,
    paddingBottom: 0,
  },
  checkRowHead: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: SPACING.sm,
  },
  checkTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: COLORS.ink,
    flex: 1,
  },
  hint: {
    fontSize: 12.5,
    color: COLORS.inkMuted,
    marginTop: 6,
    lineHeight: 18,
  },
  errHint: {
    fontSize: 12.5,
    color: COLORS.danger,
    marginTop: 6,
    lineHeight: 18,
    flexShrink: 1,
  },
  inlineErrRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: SPACING.sm,
  },
  linkText: {
    fontSize: 12.5,
    fontWeight: '700',
    color: COLORS.blue,
    textDecorationLine: 'underline',
    marginTop: 6,
  },
  retryLinkWrap: {
    alignSelf: 'flex-start',
  },
  subAction: {
    gap: SPACING.sm,
  },
  smallBtn: {
    alignSelf: 'flex-start',
    marginTop: 2,
  },
  errorBox: {
    backgroundColor: COLORS.dangerTint,
    borderWidth: 1,
    borderColor: COLORS.dangerBorder,
    borderRadius: RADII.md,
    padding: SPACING.md,
    marginTop: SPACING.sm,
    gap: SPACING.sm,
  },
  micMeter: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    height: 54,
    backgroundColor: COLORS.bg,
    borderRadius: RADII.md,
    borderWidth: 1,
    borderColor: COLORS.borderSoft,
    paddingHorizontal: SPACING.sm,
    paddingVertical: SPACING.xs,
    marginBottom: SPACING.sm,
  },
  micBar: {
    flex: 1,
    marginHorizontal: 1.5,
    borderRadius: 3,
    backgroundColor: COLORS.border,
  },
  micBarActive: {
    backgroundColor: COLORS.success,
  },
  cameraBox: {
    height: Platform.OS === 'ios' || Platform.OS === 'android' ? 240 : 220,
    borderRadius: RADII.md,
    overflow: 'hidden',
    backgroundColor: '#0b1629',
    borderWidth: 2,
    borderColor: COLORS.border,
    position: 'relative',
    marginBottom: SPACING.sm,
  },
  cameraFaceOk: {
    borderColor: COLORS.success,
  },
  cameraFaceMissing: {
    borderColor: COLORS.warning,
  },
  cameraView: {
    flex: 1,
  },
  cameraPlaceholder: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: SPACING.base,
  },
  cameraPlaceholderText: {
    color: COLORS.headerSub,
    fontSize: 13.5,
    textAlign: 'center',
  },
  captureOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(11, 31, 58, 0.72)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: SPACING.base,
  },
  countdownNum: {
    fontSize: 56,
    fontWeight: '800',
    color: COLORS.white,
    marginBottom: SPACING.xs,
  },
  countdownLabel: {
    fontSize: 14,
    fontWeight: '600',
    color: COLORS.white,
    textAlign: 'center',
  },
  capturedPhoto: {
    ...StyleSheet.absoluteFillObject,
  },
  photoTag: {
    position: 'absolute',
    top: SPACING.sm,
    right: SPACING.sm,
    backgroundColor: 'rgba(15, 23, 42, 0.85)',
    paddingHorizontal: SPACING.sm + 2,
    paddingVertical: 4,
    borderRadius: RADII.pill,
  },
  photoTagText: {
    color: COLORS.white,
    fontSize: 11.5,
    fontWeight: '700',
  },
  faceBadge: {
    position: 'absolute',
    bottom: SPACING.sm,
    left: SPACING.sm,
    paddingHorizontal: SPACING.sm + 2,
    paddingVertical: 4,
    borderRadius: RADII.pill,
  },
  faceBadgeOk: {
    backgroundColor: COLORS.success,
  },
  faceBadgeChecking: {
    backgroundColor: COLORS.navy,
  },
  faceBadgeFail: {
    backgroundColor: COLORS.danger,
  },
  faceBadgeText: {
    color: COLORS.white,
    fontSize: 11.5,
    fontWeight: '700',
  },
  agreeBtn: {
    marginTop: SPACING.md,
    marginBottom: SPACING.xs,
  },
  summaryBar: {
    backgroundColor: COLORS.warningTint,
    borderWidth: 1,
    borderColor: COLORS.warningBorder,
    borderRadius: RADII.md,
    paddingHorizontal: SPACING.base,
    paddingVertical: SPACING.md,
  },
  summaryBarReady: {
    backgroundColor: COLORS.successTint,
    borderColor: COLORS.successBorder,
  },
  summaryText: {
    fontSize: 13.5,
    fontWeight: '600',
    color: COLORS.warning,
    textAlign: 'center',
  },
  summaryTextReady: {
    color: COLORS.success,
  },
  actionsWrap: {
    gap: SPACING.sm,
    marginBottom: SPACING.sm,
  },
  startError: {
    fontSize: 13,
    color: COLORS.danger,
    fontWeight: '600',
    textAlign: 'center',
  },
  popupBody: {
    alignItems: 'center',
    gap: SPACING.sm,
  },
  iconCircle: {
    width: 48,
    height: 48,
    borderRadius: RADII.pill,
    backgroundColor: COLORS.dangerTint,
    borderWidth: 1,
    borderColor: COLORS.dangerBorder,
    justifyContent: 'center',
    alignItems: 'center',
  },
  iconText: {
    fontSize: 22,
    color: COLORS.danger,
  },
  popupTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: COLORS.navy,
    textAlign: 'center',
  },
  popupMsg: {
    fontSize: 14,
    color: COLORS.inkMuted,
    textAlign: 'center',
    lineHeight: 20,
    marginBottom: SPACING.sm,
  },
});
