import React from 'react';
import { useCameraRecording } from '../../context/CameraRecordingContext';

export default function RecordingRecoveryHandler() {
  const rec = useCameraRecording();
  if (!rec) return null;

  if (rec.recoveryNotice) {
    return (
      <div
        role="status"
        style={{
          padding: '8px 12px',
          borderRadius: '8px',
          background: '#dcfce7',
          border: '1px solid #86efac',
          color: '#166534',
          fontSize: '0.82rem',
          fontWeight: 600,
          marginBottom: '8px',
        }}
      >
        ✓ {rec.recoveryNotice}
      </div>
    );
  }

  const hasProblem =
    rec.recordingState === 'interrupted' ||
    rec.recordingState === 'failed' ||
    rec.networkState === 'reconnecting' ||
    Boolean(rec.lastError);

  if (!hasProblem) return null;

  const isCritical = rec.recordingState === 'interrupted' || rec.recordingState === 'failed';

  return (
    <div
      role="alert"
      style={{
        padding: '8px 12px',
        borderRadius: '8px',
        background: isCritical ? '#fef2f2' : '#fffbeb',
        border: `1px solid ${isCritical ? '#fca5a5' : '#fcd34d'}`,
        color: isCritical ? '#991b1b' : '#92400e',
        fontSize: '0.82rem',
        marginBottom: '8px',
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        gap: '10px',
        flexWrap: 'wrap',
      }}
    >
      <span>
        {rec.networkState === 'reconnecting'
          ? 'Network disconnected — recording continues locally and finalized segments will upload automatically when connection returns. Your exam answers remain safe.'
          : rec.lastError || 'Camera recording was interrupted. Keep your camera connected and stay on this tab.'}
      </span>
      {rec.networkState === 'connected' && rec.pendingCount > 0 && (
        <button
          type="button"
          className="btn btn-sm btn-primary"
          onClick={() => rec.retryUploadsNow()}
        >
          Retry Sync ({rec.pendingCount})
        </button>
      )}
    </div>
  );
}
