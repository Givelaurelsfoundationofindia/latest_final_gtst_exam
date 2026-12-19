import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { AuthContext } from './AuthContext';
import { ExamContext } from './ExamContext';
import { SystemCheckContext } from './SystemCheckContext';
import {
  DEFAULT_SEGMENT_DURATION_MS,
  TARGET_VIDEO_BITS_PER_SECOND,
  computeBlobSha256,
  createVideoOnlyStream,
  selectSupportedVideoMimeType,
} from '../utils/recordingMedia';
import {
  deletePendingSegment,
  getPendingStorageStats,
  listPendingSegments,
  savePendingSegment,
} from '../utils/recordingIndexedDb';
import {
  confirmSegmentUploaded,
  finalizeCameraRecording,
  requestSegmentUploadUrl,
  sendRecordingEvent,
  sendRecordingHeartbeat,
  startCameraRecordingSession,
  uploadSegmentDirectToSupabase,
} from '../services/cameraRecordingService';

export const CameraRecordingContext = createContext(null);

const CONSENT_STORAGE_PREFIX = 'gtst_camera_rec_consent_';
const HEARTBEAT_INTERVAL_MS = 20_000;
const FINALIZE_FLUSH_BUDGET_MS = 12_000;
const RETRY_DELAYS_MS = [2000, 4000, 8000, 16000, 30000];

function readConsent(registrationId) {
  if (!registrationId) return false;
  try {
    return sessionStorage.getItem(`${CONSENT_STORAGE_PREFIX}${registrationId}`) === '1';
  } catch {
    return false;
  }
}

function writeConsent(registrationId, value) {
  if (!registrationId) return;
  try {
    if (value) sessionStorage.setItem(`${CONSENT_STORAGE_PREFIX}${registrationId}`, '1');
    else sessionStorage.removeItem(`${CONSENT_STORAGE_PREFIX}${registrationId}`);
  } catch {
    // Ignore storage restriction
  }
}

export function CameraRecordingProvider({ children }) {
  const { student, token } = useContext(AuthContext);
  const { sessionId: attemptId, submitted, examLoading } = useContext(ExamContext);
  const { camera, examSettings, termsAccepted, proctoringAcknowledged } = useContext(SystemCheckContext);
  const location = useLocation();

  const registrationId = student?.registrationId || null;
  const onExamRoute = location.pathname === '/exam' || location.pathname === '/summary';

  const [consentAcknowledged, setConsentState] = useState(() => readConsent(registrationId));
  const [recordingSessionId, setRecordingSessionId] = useState(null);
  const [recordingState, setRecordingState] = useState('idle'); // idle | initializing | recording | interrupted | finalizing | completed | incomplete | failed
  const [cameraState, setCameraState] = useState('connecting'); // connected | connecting | disconnected | revoked
  const [uploadState, setUploadState] = useState('synced'); // synced | uploading | pending | error
  const [networkState, setNetworkState] = useState(navigator.onLine ? 'connected' : 'reconnecting');

  const [mimeType, setMimeType] = useState(null);
  const [uploadedCount, setUploadedCount] = useState(0);
  const [pendingCount, setPendingCount] = useState(0);
  const [pendingBytes, setPendingBytes] = useState(0);
  const [currentUploadPercent, setCurrentUploadPercent] = useState(0);
  const [activeSegmentNumber, setActiveSegmentNumber] = useState(0);
  const [lastError, setLastError] = useState('');
  const [storageWarning, setStorageWarning] = useState('');
  const [recoveryNotice, setRecoveryNotice] = useState('');
  const [isFinalizing, setIsFinalizing] = useState(false);

  const tokenRef = useRef(token);
  tokenRef.current = token;
  const sessionIdRef = useRef(null);
  const attemptIdRef = useRef(null);
  const mimeTypeRef = useRef(null);
  const segmentDurationMsRef = useRef(DEFAULT_SEGMENT_DURATION_MS);
  const nextSegmentNumberRef = useRef(1);
  const highestCreatedSegmentRef = useRef(0);
  const verifiedSetRef = useRef(new Set());
  const inMemoryFallbackQueueRef = useRef([]);

  const videoStreamRef = useRef(null);
  const activeRecorderRef = useRef(null);
  const activeRecorderStartTsRef = useRef(0);
  const segmentTimerRef = useRef(null);
  const inFlightOnStopRef = useRef(new Set());
  const uploadLoopPromiseRef = useRef(null);
  const retryTimerRef = useRef(null);
  const retryAttemptRef = useRef(0);
  const wasOfflineOrPendingRef = useRef(false);
  const finalizedForAttemptRef = useRef(null);
  const startedForAttemptRef = useRef(null);
  const consentRef = useRef(consentAcknowledged);
  consentRef.current = Boolean(consentAcknowledged || termsAccepted || proctoringAcknowledged);
  const recordingStateRef = useRef(recordingState);
  recordingStateRef.current = recordingState;

  const setRecState = useCallback((next) => {
    recordingStateRef.current = next;
    setRecordingState(next);
  }, []);

  useEffect(() => {
    setConsentState(readConsent(registrationId));
  }, [registrationId]);

  const acknowledgeConsent = useCallback(() => {
    setConsentState(true);
    writeConsent(registrationId, true);
  }, [registrationId]);

  const emitEventSafe = useCallback((eventType, eventMetadata = null) => {
    const sid = sessionIdRef.current;
    const tok = tokenRef.current;
    if (!sid || !tok) return;
    sendRecordingEvent(tok, sid, { eventType, eventMetadata }).catch(() => {});
  }, []);

  const refreshPendingStats = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) {
      setPendingCount(0);
      setPendingBytes(0);
      return { count: 0, totalBytes: 0 };
    }
    const stats = await getPendingStorageStats(sid);
    const memCount = inMemoryFallbackQueueRef.current.length;
    const memBytes = inMemoryFallbackQueueRef.current.reduce((s, r) => s + (r.fileSizeBytes || 0), 0);
    const totalCount = (stats.available ? stats.count : 0) + memCount;
    const totalBytes = (stats.available ? stats.totalBytes : 0) + memBytes;
    setPendingCount(totalCount);
    setPendingBytes(totalBytes);
    if (!stats.available) {
      setStorageWarning('Browser local recording storage (IndexedDB) is unavailable. Keep this tab open and connected.');
    } else if (stats.atLimit) {
      setStorageWarning('Local offline video buffer is full. Reconnect internet immediately to sync pending segments.');
    } else if (stats.nearLimit) {
      setStorageWarning('Local offline video buffer is nearing capacity. Please restore internet connectivity.');
    } else {
      setStorageWarning('');
    }
    return { count: totalCount, totalBytes };
  }, []);

  const drainUploadQueueRef = useRef(null);

  const scheduleRetry = useCallback(() => {
    if (retryTimerRef.current) return;
    const idx = Math.min(retryAttemptRef.current, RETRY_DELAYS_MS.length - 1);
    const jitter = Math.floor(Math.random() * 1200);
    const delay = RETRY_DELAYS_MS[idx] + jitter;
    retryAttemptRef.current += 1;
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      if (drainUploadQueueRef.current) void drainUploadQueueRef.current();
    }, delay);
  }, []);

  const uploadSinglePendingRecord = useCallback(async (record) => {
    const sid = record.recordingSessionId || sessionIdRef.current;
    const tok = tokenRef.current;
    if (!sid || !tok) return false;

    if (verifiedSetRef.current.has(record.segmentNumber)) {
      await deletePendingSegment(sid, record.segmentNumber).catch(() => {});
      return true;
    }

    setUploadState('uploading');
    setCurrentUploadPercent(0);

    const urlRes = await requestSegmentUploadUrl(tok, sid, {
      segmentNumber: record.segmentNumber,
      fileSizeBytes: record.fileSizeBytes || record.blob?.size || 0,
      mimeType: record.mimeType || mimeTypeRef.current || 'video/webm',
    });

    if (urlRes?.alreadyUploaded) {
      verifiedSetRef.current.add(record.segmentNumber);
      setUploadedCount(verifiedSetRef.current.size);
      await deletePendingSegment(sid, record.segmentNumber).catch(() => {});
      return true;
    }

    if (!urlRes?.uploadUrl) {
      throw new Error('Server did not return a signed upload URL');
    }

    await uploadSegmentDirectToSupabase({
      uploadUrl: urlRes.uploadUrl,
      blob: record.blob,
      mimeType: urlRes.contentType || record.mimeType || 'video/webm',
      onProgress: (pct) => setCurrentUploadPercent(pct),
    });

    const confirmRes = await confirmSegmentUploaded(tok, sid, {
      segmentNumber: record.segmentNumber,
      fileSizeBytes: record.fileSizeBytes || record.blob?.size || 0,
      mimeType: record.mimeType || mimeTypeRef.current || 'video/webm',
      checksum: record.checksum || null,
      durationSeconds: record.durationSeconds ?? 60,
    });

    if (!confirmRes?.success) {
      throw new Error('Backend did not confirm segment upload');
    }

    verifiedSetRef.current.add(record.segmentNumber);
    setUploadedCount(verifiedSetRef.current.size);
    await deletePendingSegment(sid, record.segmentNumber).catch(() => {});
    return true;
  }, []);

  const drainUploadQueue = useCallback(async () => {
    const sid = sessionIdRef.current;
    const tok = tokenRef.current;
    if (!sid || !tok) return;
    if (uploadLoopPromiseRef.current) {
      await uploadLoopPromiseRef.current;
      // Re-check once after awaiting in case a new segment arrived while the prior drain ran
      const afterStats = await getPendingStorageStats(sid);
      if ((!afterStats.available || afterStats.count === 0) && inMemoryFallbackQueueRef.current.length === 0) {
        return;
      }
      if (uploadLoopPromiseRef.current) {
        await uploadLoopPromiseRef.current;
        return;
      }
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setNetworkState('reconnecting');
      setUploadState('pending');
      wasOfflineOrPendingRef.current = true;
      return;
    }

    const loopPromise = (async () => {
      let hadFailure = false;

      try {
        // Load from IndexedDB first, plus any in-memory fallback items
        let idbItems = [];
        try {
          idbItems = await listPendingSegments(sid);
        } catch {
          idbItems = [];
        }

        const combined = [...idbItems, ...inMemoryFallbackQueueRef.current];
        const seen = new Set();
        const ordered = combined
          .filter((item) => {
            if (!item || seen.has(item.segmentNumber)) return false;
            seen.add(item.segmentNumber);
            return true;
          })
          .sort((a, b) => a.segmentNumber - b.segmentNumber);

        if (ordered.length > 0) {
          setUploadState('uploading');
        }

        for (const item of ordered) {
          if (!navigator.onLine) {
            hadFailure = true;
            wasOfflineOrPendingRef.current = true;
            setNetworkState('reconnecting');
            break;
          }
          try {
            await uploadSinglePendingRecord(item);
            inMemoryFallbackQueueRef.current = inMemoryFallbackQueueRef.current.filter(
              (m) => m.segmentNumber !== item.segmentNumber
            );
            if (retryAttemptRef.current > 0) {
              emitEventSafe('UPLOAD_RETRY_SUCCEEDED', { segmentNumber: item.segmentNumber });
            }
            retryAttemptRef.current = 0;
            setLastError('');
          } catch (err) {
            hadFailure = true;
            wasOfflineOrPendingRef.current = true;
            const msg = err?.data?.message || err?.message || 'Segment upload failed; will retry';
            setLastError(msg);
            setUploadState(navigator.onLine ? 'error' : 'pending');
            emitEventSafe('UPLOAD_FAILED', {
              segmentNumber: item.segmentNumber,
              reason: msg,
              status: err?.status ?? null,
            });
            if (err?.status === 507) {
              setStorageWarning(msg);
              emitEventSafe('STORAGE_QUOTA_WARNING', { reason: msg });
            }
            break;
          }
        }

        const stats = await refreshPendingStats();
        if (!hadFailure && stats.count === 0) {
          setCurrentUploadPercent(100);
          setUploadState('synced');
          if (wasOfflineOrPendingRef.current) {
            wasOfflineOrPendingRef.current = false;
            setRecoveryNotice('Recording synchronization restored. All segments uploaded.');
            emitEventSafe('RECOVERY_COMPLETED', { uploadedSegments: verifiedSetRef.current.size });
            setTimeout(() => setRecoveryNotice(''), 6000);
          }
        } else {
          setUploadState(navigator.onLine ? (hadFailure ? 'error' : 'pending') : 'pending');
          scheduleRetry();
        }
      } finally {
        if (uploadLoopPromiseRef.current === loopPromise) {
          uploadLoopPromiseRef.current = null;
        }
      }
    })();

    uploadLoopPromiseRef.current = loopPromise;
    await loopPromise;
  }, [emitEventSafe, refreshPendingStats, scheduleRetry, uploadSinglePendingRecord]);

  drainUploadQueueRef.current = drainUploadQueue;

  // Starts a single self-contained MediaRecorder instance for one segment.
  // Each segment is stopped cleanly to emit a complete playable container header,
  // while the underlying camera MediaStream stays continuously open.
  const startNextSegmentRef = useRef(null);

  const stopActiveRecorder = useCallback(async (waitForBlob = true) => {
    if (segmentTimerRef.current) {
      clearTimeout(segmentTimerRef.current);
      segmentTimerRef.current = null;
    }
    const rec = activeRecorderRef.current;
    activeRecorderRef.current = null;
    if (rec && rec.state !== 'inactive') {
      if (!waitForBlob) {
        try { rec.stop(); } catch { /* ignore */ }
      } else {
        await new Promise((resolve) => {
          const safetyTimer = setTimeout(resolve, 4500);
          const onStopped = () => {
            clearTimeout(safetyTimer);
            resolve();
          };
          rec.addEventListener('stop', onStopped, { once: true });
          try {
            rec.stop();
          } catch {
            clearTimeout(safetyTimer);
            resolve();
          }
        });
      }
    }
    // Wait for every in-flight onstop persistence task (SHA-256 + IndexedDB write)
    if (waitForBlob && inFlightOnStopRef.current.size > 0) {
      await Promise.race([
        Promise.allSettled([...inFlightOnStopRef.current]),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ]);
    }
  }, []);

  const startNextSegment = useCallback(() => {
    const sid = sessionIdRef.current;
    const stream = videoStreamRef.current;
    if (!sid || !stream) return;

    const liveTrack = stream.getVideoTracks().find((t) => t.readyState === 'live');
    if (!liveTrack) {
      setCameraState('disconnected');
      setRecState('interrupted');
      setLastError('Camera stream ended unexpectedly.');
      emitEventSafe('CAMERA_DISCONNECTED', { reason: 'no_live_video_track' });
      return;
    }

    const chosenMime = mimeTypeRef.current || selectSupportedVideoMimeType();
    if (!chosenMime) {
      setRecState('failed');
      setLastError('This browser does not support video recording (MediaRecorder).');
      emitEventSafe('RECORDING_ERROR', { reason: 'unsupported_mediarecorder' });
      return;
    }

    const segmentNumber = nextSegmentNumberRef.current;
    nextSegmentNumberRef.current += 1;
    highestCreatedSegmentRef.current = Math.max(highestCreatedSegmentRef.current, segmentNumber);
    setActiveSegmentNumber(segmentNumber);

    const chunks = [];
    let recorder;
    try {
      const options = { videoBitsPerSecond: TARGET_VIDEO_BITS_PER_SECOND };
      if (chosenMime) options.mimeType = chosenMime;
      recorder = new MediaRecorder(stream, options);
    } catch (err) {
      try {
        recorder = new MediaRecorder(stream);
      } catch (fallbackErr) {
        setRecState('failed');
        setLastError(fallbackErr?.message || err?.message || 'Unable to start camera recorder');
        emitEventSafe('RECORDING_ERROR', { reason: fallbackErr?.message || err?.message || 'init_failed' });
        return;
      }
    }

    const segmentStartTs = Date.now();
    activeRecorderRef.current = recorder;
    activeRecorderStartTsRef.current = segmentStartTs;

    recorder.ondataavailable = (evt) => {
      if (evt.data && evt.data.size > 0) {
        chunks.push(evt.data);
      }
    };

    recorder.onerror = (evt) => {
      const errMsg = evt?.error?.message || 'MediaRecorder error during segment capture';
      setRecState('interrupted');
      setLastError(errMsg);
      emitEventSafe('RECORDING_ERROR', { segmentNumber, reason: errMsg });
    };

    recorder.onstop = () => {
      const task = (async () => {
        const resolvedMime = recorder.mimeType || chosenMime || 'video/webm';
        const durationSec = Math.max(1, Math.round((Date.now() - segmentStartTs) / 1000));
        const blob = new Blob(chunks, { type: resolvedMime });

        if (!blob || blob.size === 0) {
          emitEventSafe('SEGMENT_FINALIZATION_FAILED', { segmentNumber, reason: 'empty_blob' });
          return;
        }

        const checksum = await computeBlobSha256(blob);
        const record = {
          recordingSessionId: sid,
          attemptId: attemptIdRef.current,
          segmentNumber,
          blob,
          mimeType: resolvedMime,
          fileSizeBytes: blob.size,
          durationSeconds: durationSec,
          checksum,
          createdAt: new Date().toISOString(),
        };

        try {
          await savePendingSegment(record);
        } catch (storageErr) {
          // Fallback to in-memory buffer for this tab if IndexedDB is blocked/full,
          // and display an honest warning to the student.
          if (inMemoryFallbackQueueRef.current.length < 10) {
            inMemoryFallbackQueueRef.current.push(record);
          }
          setStorageWarning(storageErr?.message || 'Offline local storage unavailable; keeping segment in active tab memory.');
          emitEventSafe('STORAGE_QUOTA_WARNING', {
            segmentNumber,
            reason: storageErr?.message || 'indexeddb_write_failed',
          });
        }

        await refreshPendingStats();
        if (drainUploadQueueRef.current) void drainUploadQueueRef.current();
      })().finally(() => {
        inFlightOnStopRef.current.delete(task);
      });
      inFlightOnStopRef.current.add(task);
    };

    try {
      // Do NOT use timeslice splitting; stop() at 60s produces one independently playable file.
      recorder.start();
      setRecState('recording');
      setCameraState('connected');
    } catch (startErr) {
      setRecState('failed');
      setLastError(startErr?.message || 'Failed to begin camera recording');
      emitEventSafe('RECORDING_ERROR', { segmentNumber, reason: startErr?.message || 'start_failed' });
      return;
    }

    const durationMs = segmentDurationMsRef.current || DEFAULT_SEGMENT_DURATION_MS;
    segmentTimerRef.current = setTimeout(() => {
      segmentTimerRef.current = null;
      if (activeRecorderRef.current === recorder && recorder.state === 'recording') {
        try {
          recorder.stop();
        } catch {
          // ignore
        }
        // Immediately spin up the next segment on the SAME camera stream without releasing the camera.
        if (recordingStateRef.current === 'recording' && startNextSegmentRef.current) {
          startNextSegmentRef.current();
        }
      }
    }, durationMs);
  }, [emitEventSafe, refreshPendingStats]);

  startNextSegmentRef.current = startNextSegment;

  // =========================================================================
  // START / RESUME RECORDING AUTOMATICALLY WHEN EXAM IS ACTIVE
  // =========================================================================
  useEffect(() => {
    if (
      !student ||
      !token ||
      !attemptId ||
      submitted ||
      examLoading ||
      !onExamRoute ||
      !examSettings?.cameraRequired
    ) {
      return undefined;
    }

    if (!camera?.stream || !camera.ready) {
      setCameraState(camera?.error ? 'disconnected' : 'connecting');
      return undefined;
    }

    const videoOnly = createVideoOnlyStream(camera.stream);
    if (!videoOnly) {
      setCameraState('disconnected');
      setRecState('interrupted');
      return undefined;
    }

    // If already running for this attempt, attach fresh live track if camera recovered
    if (startedForAttemptRef.current === attemptId && sessionIdRef.current) {
      videoStreamRef.current = videoOnly;
      setCameraState('connected');
      if (recordingStateRef.current === 'interrupted') {
        emitEventSafe('CAMERA_RECONNECTED', {});
        emitEventSafe('RECORDING_RESUMED', {});
        startNextSegment();
      }
      return undefined;
    }

    let cancelled = false;
    startedForAttemptRef.current = attemptId;
    attemptIdRef.current = attemptId;
    videoStreamRef.current = videoOnly;

    const detectedMime = selectSupportedVideoMimeType();
    if (!detectedMime) {
      setRecState('failed');
      setLastError('Your browser does not support continuous camera video recording (MediaRecorder).');
      return undefined;
    }
    mimeTypeRef.current = detectedMime;
    setMimeType(detectedMime);
    setRecState('initializing');
    setCameraState('connected');

    (async () => {
      try {
        const res = await startCameraRecordingSession(tokenRef.current, {
          attemptId,
          mimeType: detectedMime,
          segmentDurationSeconds: Math.round(DEFAULT_SEGMENT_DURATION_MS / 1000),
          consentAcknowledged: Boolean(consentRef.current),
        });
        if (cancelled) return;

        const sid = res?.recordingSessionId || res?.session?.recording_session_id;
        if (!sid) throw new Error('Backend did not return a recordingSessionId');

        sessionIdRef.current = sid;
        setRecordingSessionId(sid);

        const segSec = Number(res?.config?.segmentDurationSeconds || 60);
        segmentDurationMsRef.current = Math.max(10_000, segSec * 1000);

        const alreadyUploaded = Array.isArray(res?.uploadedSegmentNumbers) ? res.uploadedSegmentNumbers : [];
        verifiedSetRef.current = new Set(alreadyUploaded);
        setUploadedCount(verifiedSetRef.current.size);

        // Clean any already-verified segments out of IndexedDB to prevent duplicates
        let localPending = [];
        try {
          localPending = await listPendingSegments(sid);
          for (const entry of localPending) {
            if (verifiedSetRef.current.has(entry.segmentNumber)) {
              await deletePendingSegment(sid, entry.segmentNumber).catch(() => {});
            }
          }
          localPending = localPending.filter((entry) => !verifiedSetRef.current.has(entry.segmentNumber));
        } catch {
          localPending = [];
        }

        const maxUploaded = alreadyUploaded.length ? Math.max(...alreadyUploaded) : 0;
        const maxLocal = localPending.length ? Math.max(...localPending.map((p) => p.segmentNumber)) : 0;
        nextSegmentNumberRef.current = Math.max(maxUploaded, maxLocal) + 1;
        highestCreatedSegmentRef.current = Math.max(maxUploaded, maxLocal);

        await refreshPendingStats();
        if (localPending.length > 0) {
          wasOfflineOrPendingRef.current = true;
          emitEventSafe('RECOVERY_STARTED', { pendingSegments: localPending.length });
          void drainUploadQueue();
        }

        emitEventSafe('RECORDING_STARTED', {
          mimeType: detectedMime,
          audioEnabled: false,
          resumed: Boolean(res?.resumed),
        });

        startNextSegment();
      } catch (err) {
        if (cancelled) return;
        startedForAttemptRef.current = null;
        setRecState('failed');
        setLastError(err?.data?.message || err?.message || 'Unable to initialize camera recording');
      }
    })();

    return () => {
      cancelled = true;
      if (!sessionIdRef.current && startedForAttemptRef.current === attemptId) {
        startedForAttemptRef.current = null;
      }
    };
  }, [
    student,
    token,
    attemptId,
    submitted,
    examLoading,
    onExamRoute,
    examSettings?.cameraRequired,
    camera?.stream,
    camera?.ready,
    camera?.error,
    drainUploadQueue,
    emitEventSafe,
    refreshPendingStats,
    startNextSegment,
  ]);

  // =========================================================================
  // MONITOR CAMERA TRACK LOSS, PERMISSION REVOCATION, VISIBILITY & NETWORK
  // =========================================================================
  useEffect(() => {
    const stream = camera?.stream;
    const track = stream?.getVideoTracks?.()?.[0];
    if (!track) return undefined;

    const handleEnded = () => {
      setCameraState('disconnected');
      if (recordingStateRef.current === 'recording') {
        setRecState('interrupted');
        setLastError('Camera disconnected during the examination.');
        emitEventSafe('CAMERA_DISCONNECTED', { reason: 'track_ended' });
        emitEventSafe('RECORDING_INTERRUPTED', { reason: 'camera_track_ended' });
        void stopActiveRecorder(true);
      }
    };
    const handleMute = () => {
      setCameraState('disconnected');
      emitEventSafe('CAMERA_DISCONNECTED', { reason: 'track_muted' });
    };
    const handleUnmute = () => {
      setCameraState('connected');
      emitEventSafe('CAMERA_RECONNECTED', { reason: 'track_unmuted' });
    };

    track.addEventListener('ended', handleEnded);
    track.addEventListener('mute', handleMute);
    track.addEventListener('unmute', handleUnmute);
    return () => {
      track.removeEventListener('ended', handleEnded);
      track.removeEventListener('mute', handleMute);
      track.removeEventListener('unmute', handleUnmute);
    };
  }, [camera?.stream, emitEventSafe, stopActiveRecorder]);

  // Detect browser camera permission revocation via Permissions API
  useEffect(() => {
    if (!recordingSessionId || !navigator.permissions?.query) return undefined;
    let permStatus = null;
    let cancelled = false;
    navigator.permissions
      .query({ name: 'camera' })
      .then((status) => {
        if (cancelled) return;
        permStatus = status;
        status.onchange = () => {
          if (status.state === 'denied') {
            setCameraState('revoked');
            setRecState('interrupted');
            setLastError('Camera permission was revoked in browser settings.');
            emitEventSafe('CAMERA_PERMISSION_REVOKED', { state: status.state });
            void stopActiveRecorder(true);
          } else if (status.state === 'granted') {
            emitEventSafe('CAMERA_PERMISSION_GRANTED', { state: status.state });
          }
        };
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      if (permStatus) permStatus.onchange = null;
    };
  }, [recordingSessionId, emitEventSafe, stopActiveRecorder]);

  // Tab visibility & online/offline listeners
  useEffect(() => {
    if (!recordingSessionId) return undefined;

    const handleVisibility = () => {
      emitEventSafe(document.hidden ? 'TAB_HIDDEN' : 'TAB_VISIBLE', {
        visibilityState: document.visibilityState,
      });
    };
    const handleOffline = () => {
      setNetworkState('reconnecting');
      wasOfflineOrPendingRef.current = true;
      setUploadState('pending');
      emitEventSafe('NETWORK_OFFLINE', {});
    };
    const handleOnline = () => {
      setNetworkState('connected');
      retryAttemptRef.current = 0;
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      emitEventSafe('NETWORK_ONLINE', {});
      void drainUploadQueue();
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, [recordingSessionId, drainUploadQueue, emitEventSafe]);

  // Periodic heartbeat to Railway backend
  useEffect(() => {
    if (!recordingSessionId || !token || submitted) return undefined;
    const sendBeat = () => {
      if (!navigator.onLine) return;
      const effectiveStatus =
        recordingStateRef.current === 'interrupted'
          ? 'interrupted'
          : recordingStateRef.current === 'failed'
            ? 'failed'
            : pendingCount > 0
              ? 'uploading'
              : 'recording';
      sendRecordingHeartbeat(tokenRef.current, recordingSessionId, {
        status: effectiveStatus,
        pendingLocalSegments: pendingCount,
        cameraActive: cameraState === 'connected',
        lastError: lastError || null,
      }).catch(() => {});
    };
    const timer = setInterval(sendBeat, HEARTBEAT_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [recordingSessionId, token, submitted, pendingCount, cameraState, lastError]);

  // =========================================================================
  // INDEPENDENT RECORDING FINALIZATION WHEN EXAM IS SUBMITTED
  // Never blocks or loses exam answers; runs with bounded retry budget.
  // =========================================================================
  useEffect(() => {
    const sid = sessionIdRef.current;
    const attId = attemptIdRef.current;
    if (!submitted || !sid || !tokenRef.current) return undefined;
    if (finalizedForAttemptRef.current === (attId || sid)) return undefined;

    finalizedForAttemptRef.current = attId || sid;
    setIsFinalizing(true);
    setRecState('finalizing');

    (async () => {
      try {
        // 1. Finalize the in-progress segment cleanly
        await stopActiveRecorder(true);

        // 2. Drain pending segments within a controlled time budget
        const deadline = Date.now() + FINALIZE_FLUSH_BUDGET_MS;
        while (Date.now() < deadline && navigator.onLine) {
          await drainUploadQueue();
          const stats = await refreshPendingStats();
          if (stats.count === 0) break;
          await new Promise((r) => setTimeout(r, 1500));
        }

        // 3. Call finalize API — server independently verifies expected vs uploaded segments
        const finRes = await finalizeCameraRecording(tokenRef.current, sid, {
          totalSegmentsExpected: highestCreatedSegmentRef.current,
          reason: 'exam_submitted',
        });

        setRecState(finRes?.status || 'incomplete');
      } catch (err) {
        setRecState('incomplete');
        setLastError(err?.message || 'Final recording sync could not complete');
      } finally {
        setIsFinalizing(false);
      }
    })();

    return undefined;
  }, [submitted, drainUploadQueue, refreshPendingStats, stopActiveRecorder]);

  // Cleanup on logout / unmount
  useEffect(() => {
    if (!student) {
      void stopActiveRecorder(false);
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      sessionIdRef.current = null;
      attemptIdRef.current = null;
      startedForAttemptRef.current = null;
      finalizedForAttemptRef.current = null;
      verifiedSetRef.current = new Set();
      inMemoryFallbackQueueRef.current = [];
      setRecordingSessionId(null);
      setRecState('idle');
      setUploadedCount(0);
      setPendingCount(0);
      setPendingBytes(0);
      setLastError('');
      setStorageWarning('');
      setRecoveryNotice('');
    }
  }, [student, stopActiveRecorder]);

  const value = useMemo(
    () => ({
      consentAcknowledged,
      acknowledgeConsent,
      recordingSessionId,
      recordingState,
      cameraState,
      uploadState,
      networkState,
      mimeType,
      uploadedCount,
      pendingCount,
      pendingBytes,
      currentUploadPercent,
      activeSegmentNumber,
      lastError,
      storageWarning,
      recoveryNotice,
      isFinalizing,
      retryUploadsNow: drainUploadQueue,
    }),
    [
      consentAcknowledged,
      acknowledgeConsent,
      recordingSessionId,
      recordingState,
      cameraState,
      uploadState,
      networkState,
      mimeType,
      uploadedCount,
      pendingCount,
      pendingBytes,
      currentUploadPercent,
      activeSegmentNumber,
      lastError,
      storageWarning,
      recoveryNotice,
      isFinalizing,
      drainUploadQueue,
    ]
  );

  return (
    <CameraRecordingContext.Provider value={value}>
      {children}
    </CameraRecordingContext.Provider>
  );
}

export function useCameraRecording() {
  return useContext(CameraRecordingContext);
}
