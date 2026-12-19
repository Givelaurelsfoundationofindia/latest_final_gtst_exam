import React from 'react';
import { useCameraRecording } from '../../context/CameraRecordingContext';
import { formatBytes } from '../../utils/recordingMedia';

export default function RecordingUploadStatus() {
  const rec = useCameraRecording();
  if (!rec || rec.recordingState === 'idle') return null;

  const showBar = rec.uploadState === 'uploading' || rec.pendingCount > 0 || Boolean(rec.storageWarning);
  if (!showBar) return null;

  return (
    <div
      role="status"
      style={{
        padding: '8px 12px',
        borderRadius: '8px',
        border: `1px solid ${rec.storageWarning ? '#f59e0b' : '#cbd5e1'}`,
        background: rec.storageWarning ? '#fffbeb' : '#f8fafc',
        marginBottom: '8px',
        fontSize: '0.8rem',
        color: '#1e293b',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <span>
          {rec.uploadState === 'uploading'
            ? `Uploading video segment directly to secure storage (${rec.currentUploadPercent}%)…`
            : `${rec.pendingCount} finalized video segment${rec.pendingCount === 1 ? '' : 's'} queued locally (${formatBytes(rec.pendingBytes)}).`}
        </span>
        <span style={{ color: '#475569', fontSize: '0.75rem' }}>
          Verified uploaded: {rec.uploadedCount}
        </span>
      </div>

      {rec.uploadState === 'uploading' && (
        <div style={{ marginTop: '6px', height: '5px', width: '100%', background: '#e2e8f0', borderRadius: '999px', overflow: 'hidden' }}>
          <div
            style={{
              height: '100%',
              width: `${rec.currentUploadPercent}%`,
              background: '#2563eb',
              transition: 'width 150ms ease',
            }}
          />
        </div>
      )}

      {rec.storageWarning && (
        <p style={{ margin: '6px 0 0', color: '#b45309', fontWeight: 600, fontSize: '0.78rem' }}>
          ⚠ {rec.storageWarning}
        </p>
      )}
    </div>
  );
}
