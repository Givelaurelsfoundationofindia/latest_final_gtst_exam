import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { AuthContext } from './AuthContext';
import { fetchExamSettings } from '../services/examService';
import { useCamera, type UseCameraState } from '../hooks/useCamera';
import { useMicrophone, type UseMicrophoneState } from '../hooks/useMicrophone';
import { useFullscreen } from '../hooks/useFullscreen';
import { loadGates, saveGates } from '../store/storage';
import type { ExamSettings } from '../types';

export const DEFAULT_EXAM_SETTINGS: ExamSettings = {
  cameraRequired: true,
  photoCaptureEnabled: true,
  microphoneRequired: true,
  fullscreenRequired: true,
  proctoringEnabled: true,
  faceDetectionEnabled: true,
  videoRequired: true,
  networkMonitoringEnabled: true,
  tabSwitchMonitoringEnabled: true,
};

interface SystemCheckContextValue {
  cameraReady: boolean;
  setCameraReady: (v: boolean) => void;
  microphoneReady: boolean;
  setMicrophoneReady: (v: boolean) => void;
  fullscreenReady: boolean;
  setFullscreenReady: (v: boolean) => void;
  faceCount: number;
  setFaceCount: (v: number) => void;
  termsAccepted: boolean;
  setTermsAccepted: (v: boolean) => void;
  systemCheckComplete: boolean;
  proctoringAcknowledged: boolean;
  systemCheckCompleteRef: React.RefObject<boolean>;
  proctoringAcknowledgedRef: React.RefObject<boolean>;
  gatesHydrated: boolean;
  examSettings: ExamSettings;
  settingsLoaded: boolean;
  examFlowActive: boolean;
  setExamFlowActive: (v: boolean) => void;
  liveKitOwnsCamera: boolean;
  setLiveKitOwnsCamera: (v: boolean) => void;
  permissionPromptActive: boolean;
  setPermissionPromptActive: (v: boolean) => void;
  camera: UseCameraState;
  microphone: UseMicrophoneState;
  fullscreen: ReturnType<typeof useFullscreen>;
  resetSystemCheck: () => void;
  completeSystemCheck: () => void;
  completeProctoringRules: () => void;
}

export const SystemCheckContext = createContext<SystemCheckContextValue>(null as any);

export const SystemCheckProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { student, token } = useContext(AuthContext);
  const registrationId = student?.registrationId || null;
  const hasToken = Boolean(token);

  const [cameraReady, setCameraReady] = useState(false);
  const [microphoneReady, setMicrophoneReady] = useState(false);
  const [fullscreenReady, setFullscreenReady] = useState(false);
  const [faceCount, setFaceCount] = useState(0);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [systemCheckComplete, setSystemCheckComplete] = useState(false);
  const [proctoringAcknowledged, setProctoringAcknowledged] = useState(false);
  const [examSettings, setExamSettings] = useState<ExamSettings>(DEFAULT_EXAM_SETTINGS);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [examFlowActive, setExamFlowActive] = useState(false);
  const [liveKitOwnsCamera, setLiveKitOwnsCamera] = useState(false);
  const [permissionPromptActive, setPermissionPromptActive] = useState(false);
  const [gatesHydrated, setGatesHydrated] = useState(false);
  const hydratingRegRef = useRef<string | null>(null);
  const systemCheckCompleteRef = useRef(false);
  const proctoringAcknowledgedRef = useRef(false);

  const camera = useCamera({
    enabled: Boolean(
      student &&
        settingsLoaded &&
        examFlowActive &&
        examSettings.cameraRequired &&
        !liveKitOwnsCamera
    ),
  });

  const microphone = useMicrophone({
    enabled: Boolean(student && settingsLoaded && examFlowActive && examSettings.microphoneRequired),
  });

  const fullscreen = useFullscreen();

  useEffect(() => {
    setSettingsLoaded(false);
    setExamSettings(DEFAULT_EXAM_SETTINGS);
    if (!student || !token) {
      return;
    }
    let cancelled = false;
    fetchExamSettings(token)
      .then((res) => {
        if (!cancelled && res?.settings) {
          setExamSettings({ ...DEFAULT_EXAM_SETTINGS, ...res.settings });
        }
      })
      .catch(() => {
        // Keep strict defaults on transient failure.
      })
      .finally(() => {
        if (!cancelled) setSettingsLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [registrationId, hasToken]);

  useEffect(() => {
    setCameraReady(false);
    setMicrophoneReady(false);
    setFullscreenReady(false);
    setFaceCount(0);
    setTermsAccepted(false);
    if (!registrationId) {
      systemCheckCompleteRef.current = false;
      proctoringAcknowledgedRef.current = false;
      setSystemCheckComplete(false);
      setProctoringAcknowledged(false);
      setGatesHydrated(true);
      return;
    }
    let cancelled = false;
    setGatesHydrated(false);
    void loadGates(registrationId).then((gates) => {
      if (cancelled) return;
      hydratingRegRef.current = registrationId;
      systemCheckCompleteRef.current = gates.systemCheckComplete;
      proctoringAcknowledgedRef.current = gates.proctoringAcknowledged;
      setSystemCheckComplete(gates.systemCheckComplete);
      setProctoringAcknowledged(gates.proctoringAcknowledged);
      setGatesHydrated(true);
    });
    return () => {
      cancelled = true;
    };
  }, [registrationId]);

  useEffect(() => {
    if (!gatesHydrated || !registrationId) return;
    if (hydratingRegRef.current === registrationId) {
      hydratingRegRef.current = null;
      return;
    }
    void saveGates(registrationId, { systemCheckComplete, proctoringAcknowledged });
  }, [registrationId, systemCheckComplete, proctoringAcknowledged, gatesHydrated]);

  const resetSystemCheck = useCallback(() => {
    systemCheckCompleteRef.current = false;
    proctoringAcknowledgedRef.current = false;
    setCameraReady(false);
    setMicrophoneReady(false);
    setFullscreenReady(false);
    setFaceCount(0);
    setTermsAccepted(false);
    setSystemCheckComplete(false);
    setProctoringAcknowledged(false);
  }, []);

  const completeSystemCheck = useCallback(() => {
    systemCheckCompleteRef.current = true;
    setSystemCheckComplete(true);
  }, []);
  const completeProctoringRules = useCallback(() => {
    proctoringAcknowledgedRef.current = true;
    setProctoringAcknowledged(true);
  }, []);

  return (
    <SystemCheckContext.Provider
      value={{
        cameraReady,
        setCameraReady,
        microphoneReady,
        setMicrophoneReady,
        fullscreenReady,
        setFullscreenReady,
        faceCount,
        setFaceCount,
        termsAccepted,
        setTermsAccepted,
        systemCheckComplete,
        proctoringAcknowledged,
        systemCheckCompleteRef,
        proctoringAcknowledgedRef,
        gatesHydrated,
        examSettings,
        settingsLoaded,
        examFlowActive,
        setExamFlowActive,
        liveKitOwnsCamera,
        setLiveKitOwnsCamera,
        permissionPromptActive,
        setPermissionPromptActive,
        camera,
        microphone,
        fullscreen,
        resetSystemCheck,
        completeSystemCheck,
        completeProctoringRules,
      }}
    >
      {children}
    </SystemCheckContext.Provider>
  );
};

export function useSystemCheck() {
  return useContext(SystemCheckContext);
}

