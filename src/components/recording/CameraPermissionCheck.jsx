import React from 'react';
import { useCameraRecording } from '../../context/CameraRecordingContext';

export default function CameraPermissionCheck({ cameraReady, cameraError, onRetryCamera }) {
  const rec = useCameraRecording();
  const acknowledged = rec?.consentAcknowledged ?? false;

  return (
    <div
      style={{
        border: '1px solid #cbd5e1',
        borderRadius: '10px',
        padding: '14px 16px',
        background: '#f8fafc',
        marginTop: '14px',
        textAlign: 'left',
      }}
      role="region"
      aria-label="Continuous camera recording notice"
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
        <strong style={{ color: '#0f172a', fontSize: '0.95rem' }}>
          Continuous Camera-Only Recording Notice
        </strong>
        <span
          style={{
            fontSize: '0.75rem',
            fontWeight: 600,
            padding: '2px 8px',
            borderRadius: '999px',
            background: cameraReady ? '#dcfce7' : '#fef2f2',
            color: cameraReady ? '#166534' : '#991b1b',
          }}
        >
          {cameraReady ? 'Camera Connected (Video Only)' : 'Camera Required'}
        </span>
      </div>

      <p style={{ margin: '8px 0', fontSize: '0.86rem', color: '#334155', lineHeight: 1.45 }}>
        Your webcam video will be recorded continuously in 60-second segments throughout the examination
        and stored privately for authorized invigilation review. <strong>Microphone audio is disabled and is never recorded.</strong>
      </p>

      {cameraError && (
        <div style={{ marginTop: '8px', display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <span style={{ color: '#b91c1c', fontSize: '0.84rem' }}>{cameraError}</span>
          {onRetryCamera && (
            <button type="button" className="btn btn-sm btn-primary" onClick={onRetryCamera}>
              Retry Camera Permission
            </button>
          )}
        </div>
      )}

      {rec && (
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', marginTop: '8px', fontSize: '0.85rem', color: '#1e293b', cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={acknowledged}
            onChange={(e) => {
              if (e.target.checked) rec.acknowledgeConsent();
            }}
            style={{ marginTop: '3px' }}
          />
          <span>I understand that camera-only video (no microphone audio) will be recorded during this examination.</span>
        </label>
      )}
    </div>
  );
}
