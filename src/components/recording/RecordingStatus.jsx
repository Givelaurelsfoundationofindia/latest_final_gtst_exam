import React from 'react';
import { useCameraRecording } from '../../context/CameraRecordingContext';

function pillStyle(tone) {
  const palette = {
    ok: { bg: '#dcfce7', color: '#166534', border: '#86efac' },
    warn: { bg: '#fef3c7', color: '#92400e', border: '#fcd34d' },
    danger: { bg: '#fee2e2', color: '#991b1b', border: '#fca5a5' },
    info: { bg: '#e0f2fe', color: '#075985', border: '#7dd3fc' },
    neutral: { bg: '#f1f5f9', color: '#334155', border: '#cbd5e1' },
  }[tone] || { bg: '#f1f5f9', color: '#334155', border: '#cbd5e1' };

  return {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    padding: '3px 9px',
    borderRadius: '999px',
    fontSize: '0.75rem',
    fontWeight: 600,
    background: palette.bg,
    color: palette.color,
    border: `1px solid ${palette.border}`,
    whiteSpace: 'nowrap',
  };
}

export default function RecordingStatus() {
  const rec = useCameraRecording();
  if (!rec || rec.recordingState === 'idle') return null;

  const camTone = rec.cameraState === 'connected' ? 'ok' : rec.cameraState === 'connecting' ? 'warn' : 'danger';
  const camLabel =
    rec.cameraState === 'connected'
      ? 'Connected'
      : rec.cameraState === 'revoked'
        ? 'Permission Revoked'
        : rec.cameraState === 'disconnected'
          ? 'Disconnected'
          : 'Connecting';

  const recTone =
    rec.recordingState === 'recording'
      ? 'ok'
      : rec.recordingState === 'completed'
        ? 'info'
        : rec.recordingState === 'initializing' || rec.recordingState === 'finalizing'
          ? 'warn'
          : 'danger';
  const recLabel = {
    initializing: 'Starting…',
    recording: `Active (Seg #${rec.activeSegmentNumber || 1})`,
    interrupted: 'Interrupted',
    finalizing: 'Finalizing…',
    completed: 'Completed',
    incomplete: 'Incomplete',
    failed: 'Failed',
  }[rec.recordingState] || rec.recordingState;

  const upTone =
    rec.uploadState === 'synced'
      ? 'ok'
      : rec.uploadState === 'uploading'
        ? 'info'
        : rec.uploadState === 'pending'
          ? 'warn'
          : 'danger';
  const upLabel =
    rec.uploadState === 'uploading'
      ? `Uploading (${rec.currentUploadPercent}%)`
      : rec.uploadState === 'pending'
        ? `Pending (${rec.pendingCount})`
        : rec.uploadState === 'error'
          ? `Retrying (${rec.pendingCount})`
          : `Synced (${rec.uploadedCount})`;

  const netTone = rec.networkState === 'connected' ? 'ok' : 'warn';
  const netLabel = rec.networkState === 'connected' ? 'Connected' : 'Reconnecting';

  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '8px',
        padding: '6px 12px',
        background: '#ffffff',
        border: '1px solid #e2e8f0',
        borderRadius: '10px',
        marginBottom: '8px',
        fontSize: '0.78rem',
      }}
    >
      <span style={pillStyle(camTone)}>Camera: {camLabel}</span>
      <span style={pillStyle(recTone)}>
        {rec.recordingState === 'recording' && (
          <span
            style={{
              width: '7px',
              height: '7px',
              borderRadius: '50%',
              background: '#dc2626',
              display: 'inline-block',
            }}
          />
        )}
        Recording: {recLabel}
      </span>
      <span style={pillStyle(upTone)}>Upload: {upLabel}</span>
      <span style={pillStyle(netTone)}>Network: {netLabel}</span>
      <span style={{ color: '#64748b', fontSize: '0.72rem', marginLeft: 'auto' }}>
        Video Only · Mic Off
      </span>
    </div>
  );
}
