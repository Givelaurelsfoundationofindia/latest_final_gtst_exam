import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, type AppStateStatus, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSystemCheck } from '../../context/SystemCheckContext';
import { useExam } from '../../context/ExamContext';
import { useMonitoring } from '../../context/MonitoringContext';
import { useCallGuard } from '../../hooks/useCallGuard';
import { GTSTModal } from '../ui/GTSTModal';
import { GTSTButton } from '../ui/GTSTButton';
import { COLORS, RADII, SPACING } from '../../theme/tokens';
import type { RootStackParamList } from '../../types';

interface ExamSafetyProps {
  currentRouteName: keyof RootStackParamList | '';
}

const GUARDED_ROUTES: Array<keyof RootStackParamList> = [
  'ExamProctoringRules',
  'Exam',
  'Summary',
];

export function ExamSafety({ currentRouteName }: ExamSafetyProps) {
  const { examSettings, settingsLoaded, camera, microphone, fullscreen } = useSystemCheck();
  const { sessionId, submitted } = useExam();
  const { reportEvent } = useMonitoring();
  const reportRef = useRef(reportEvent);
  reportRef.current = reportEvent;

  const [warning, setWarning] = useState('');
  const [callWarning, setCallWarning] = useState('');
  const guarded =
    Boolean(currentRouteName) &&
    GUARDED_ROUTES.includes(currentRouteName as keyof RootStackParamList) &&
    !submitted;

  // ── Call / VoIP overlay guard ──────────────────────────────────────────────
  const handleFocusLost = useCallback((reason: 'call_overlay' | 'background') => {
    const msg =
      reason === 'call_overlay'
        ? '⚠ Incoming call detected. End the call to continue the exam.'
        : '⚠ You left the examination app. Return immediately to avoid a violation.';
    setCallWarning(msg);
    void reportRef.current(
      reason === 'call_overlay' ? 'INCOMING_CALL_OVERLAY' : 'TAB_SWITCH',
      msg
    ).catch(() => {});
  }, []);

  const handleFocusRestored = useCallback(() => {
    // Keep the warning modal active until the student explicitly acknowledges it
    // by tapping "I'm Back — Continue Exam", so violations are never hidden.
  }, []);

  useCallGuard({
    active: guarded,
    onFocusLost: handleFocusLost,
    onFocusRestored: handleFocusRestored,
    graceMs: 1500,
  });

  const previousMedia = useRef({ camera: camera.ready, microphone: microphone.ready });
  useEffect(() => {
    const previous = previousMedia.current;
    if (currentRouteName === 'Summary' && sessionId && !submitted) {
      if (previous.camera && !camera.ready) {
        setWarning('Camera access was lost.');
        void reportRef.current('CAMERA_DISABLED', 'Camera access was lost during summary.').catch(() => {});
      }
      if (previous.microphone && !microphone.ready && !microphone.needsActivation) {
        setWarning('Microphone access was lost.');
        void reportRef.current('MICROPHONE_DISABLED', 'Microphone access was lost during summary.').catch(() => {});
      }
    }
    previousMedia.current = { camera: camera.ready, microphone: microphone.ready };
  }, [currentRouteName, sessionId, submitted, camera.ready, microphone.ready, microphone.needsActivation]);

  // Monitor app switching / focus loss on Summary until submission is finalized.
  // (Global call guard already covers all GUARDED_ROUTES via useCallGuard above)
  useEffect(() => {
    if (currentRouteName !== 'Summary' || !sessionId || submitted) return undefined;
    let lastFocus = 0;
    const report = (type: string, message: string) => {
      setWarning(message);
      void reportRef.current(type, message).catch(() => {});
    };

    // On Summary we additionally show inline permission warnings for camera/mic loss
    return undefined;
  }, [currentRouteName, sessionId, submitted]);

  const previousFullscreen = useRef(fullscreen.isFullscreen);
  useEffect(() => {
    if (
      currentRouteName === 'Summary' &&
      !submitted &&
      sessionId &&
      examSettings.fullscreenRequired &&
      fullscreen.supported &&
      previousFullscreen.current &&
      !fullscreen.isFullscreen
    ) {
      void reportRef
        .current('FULLSCREEN_EXIT', 'Fullscreen exited during examination summary.')
        .catch(() => {});
    }
    previousFullscreen.current = fullscreen.isFullscreen;
  }, [
    fullscreen.isFullscreen,
    fullscreen.supported,
    currentRouteName,
    submitted,
    sessionId,
    examSettings.fullscreenRequired,
  ]);

  if (!settingsLoaded || !guarded) return null;

  // ── Call / VoIP warning modal (shown app-wide over all guarded routes) ──────
  if (callWarning) {
    return (
      <GTSTModal visible maxWidth={440}>
        <Text style={styles.title}>⚠ Exam Interrupted</Text>
        <Text style={styles.desc}>{callWarning}</Text>
        <Text style={[styles.desc, { color: COLORS.inkMuted, marginTop: 0 }]}>
          End all calls and return to the app immediately. This event has been recorded.
        </Text>
        <GTSTButton
          title="I'm Back — Continue Exam"
          onPress={() => setCallWarning('')}
          block
        />
      </GTSTModal>
    );
  }

  // On platforms where fullscreen is unsupported (e.g. iOS), preflight reports fullscreenSupported: false.
  const needsFullscreen =
    examSettings.fullscreenRequired && fullscreen.supported && !fullscreen.isFullscreen;
  const needsCamera = !sessionId && examSettings.cameraRequired && !camera.ready;
  const needsMicrophone = !sessionId && examSettings.microphoneRequired && !microphone.ready;

  if (needsFullscreen || needsCamera || needsMicrophone) {
    return (
      <GTSTModal visible maxWidth={440}>
        <Text style={styles.title}>
          {needsFullscreen ? 'Full-Screen Mode Required' : 'Restore Exam Devices'}
        </Text>
        <Text style={styles.desc}>Enter fullscreen to continue the examination.</Text>
        {warning ? <Text style={styles.alertText}>{warning}</Text> : null}
        {needsFullscreen ? (
          <>
            {fullscreen.error ? <Text style={styles.alertText}>{fullscreen.error}</Text> : null}
            <GTSTButton
              title="Return to Full Screen"
              onPress={() => {
                void fullscreen.enterFullscreen();
              }}
              block
            />
          </>
        ) : (
          <View style={styles.actionsCol}>
            {needsCamera ? (
              <View style={styles.deviceBlock}>
                <Text style={styles.alertText}>{camera.error || 'Connecting your camera…'}</Text>
                <GTSTButton title="Retry Camera" onPress={camera.retry} block />
              </View>
            ) : null}
            {needsMicrophone ? (
              <View style={styles.deviceBlock}>
                <Text style={styles.alertText}>
                  {microphone.error || 'Connecting your microphone…'}
                </Text>
                <GTSTButton
                  title={microphone.needsActivation ? 'Activate Microphone' : 'Retry Microphone Access'}
                  onPress={microphone.needsActivation ? microphone.resume : microphone.retry}
                  block
                />
              </View>
            ) : null}
          </View>
        )}
      </GTSTModal>
    );
  }

  if (warning && currentRouteName === 'Summary') {
    return (
      <View style={styles.floatingAlert} accessibilityRole="alert">
        <Text style={styles.floatingText}>{warning}</Text>
        <TouchableOpacity onPress={() => setWarning('')}>
          <Text style={styles.dismissText}>Dismiss</Text>
        </TouchableOpacity>
      </View>
    );
  }

  return null;
}

const styles = StyleSheet.create({
  title: {
    fontSize: 18,
    fontWeight: '700',
    color: COLORS.ink,
    marginBottom: SPACING.sm,
  },
  desc: {
    fontSize: 14,
    color: COLORS.inkMuted,
    marginBottom: SPACING.md,
    lineHeight: 20,
  },
  alertText: {
    fontSize: 13.5,
    color: COLORS.danger,
    backgroundColor: COLORS.dangerTint,
    borderWidth: 1,
    borderColor: COLORS.dangerBorder,
    borderRadius: RADII.sm,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    marginBottom: SPACING.md,
  },
  actionsCol: {
    gap: SPACING.md,
  },
  deviceBlock: {
    gap: SPACING.xs,
  },
  floatingAlert: {
    position: 'absolute',
    bottom: SPACING.xl,
    left: SPACING.base,
    right: SPACING.base,
    backgroundColor: COLORS.dangerTint,
    borderColor: COLORS.dangerBorder,
    borderWidth: 1,
    borderRadius: RADII.md,
    paddingHorizontal: SPACING.base,
    paddingVertical: SPACING.md,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: SPACING.sm,
    zIndex: 99,
  },
  floatingText: {
    flex: 1,
    fontSize: 13,
    fontWeight: '600',
    color: COLORS.dangerDark,
  },
  dismissText: {
    fontSize: 13,
    fontWeight: '700',
    color: COLORS.danger,
  },
});

