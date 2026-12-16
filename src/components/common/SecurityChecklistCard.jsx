import React from 'react';
import { getScreenShareCapability } from '../../utils/screenShareSupport';

/**
 * Reusable pre-exam & in-exam proctoring readiness summary covering desktop
 * vs mobile browser capabilities honestly without falsely claiming mobile screen
 * capture support.
 */
export default function SecurityChecklistCard({
  examSettings = {},
  cameraReady = false,
  micReady = false,
  fullscreenReady = false,
  fullscreenSupported = true,
  isOnline = true,
  liveEnabled = false,
  screenSharePreGranted = false
}) {
  const screenCap = getScreenShareCapability();
  const modeLabel = screenCap.monitoringPlatform === 'ANDROID_APP'
    ? 'Android App (MediaProjection)'
    : screenCap.monitoringPlatform === 'MOBILE_BROWSER'
      ? 'Mobile Web Browser'
      : 'Desktop Web Browser';

  const items = [
    {
      label: 'Monitoring Mode',
      ok: true,
      tone: screenCap.monitoringPlatform === 'MOBILE_BROWSER' ? 'info' : 'ok',
      detail: `${modeLabel} · ${screenCap.browserInfo?.name || 'Unknown'} (${screenCap.browserInfo?.os || 'Unknown'})`
    },
    {
      label: 'Camera Monitoring (getUserMedia)',
      ok: !examSettings.cameraRequired || cameraReady,
      detail: !examSettings.cameraRequired ? 'Optional' : cameraReady ? 'Ready' : 'Pending camera access'
    },
    {
      label: 'Microphone Check (getUserMedia)',
      ok: !examSettings.microphoneRequired || micReady,
      detail: !examSettings.microphoneRequired ? 'Optional' : micReady ? 'Audio detected' : 'Pending mic check'
    },
    {
      label: 'Screen Sharing Permission',
      ok: !liveEnabled || !screenCap.supported || screenSharePreGranted,
      tone: !screenCap.supported ? 'info' : !liveEnabled || screenSharePreGranted ? 'ok' : 'pending',
      detail: !screenCap.supported
        ? `${screenCap.platformGroup === 'ios-browser' ? 'iOS Browser' : 'Mobile Browser'}: unavailable on mobile web (webcam proctoring active)`
        : !liveEnabled
          ? `${screenCap.browserInfo?.name || 'Desktop'} compatible`
          : screenSharePreGranted
            ? screenCap.monitoringPlatform === 'ANDROID_APP'
              ? 'Native Android MediaProjection granted'
              : `${screenCap.browserInfo?.name || 'Desktop'} screen share granted`
            : 'Required before starting — click Allow Screen Share above'
    },
    {
      label: 'Browser Lock & Capabilities',
      ok: !examSettings.fullscreenRequired || !fullscreenSupported || fullscreenReady,
      tone: examSettings.fullscreenRequired && !fullscreenSupported ? 'info' : undefined,
      detail: examSettings.fullscreenRequired
        ? !fullscreenSupported
          ? 'Fullscreen unsupported on this browser — tab visibility & focus monitoring active'
          : fullscreenReady
            ? 'Fullscreen enabled · visibility & clipboard active'
            : 'Fullscreen required before starting'
        : `Tab visibility (${screenCap.capabilities?.visibilityState ? 'supported' : 'fallback'}) & clipboard guard active`
    },
    {
      label: 'Network Connection',
      ok: isOnline,
      detail: isOnline ? 'Online · auto-reconnect ready' : 'Offline · reconnect required'
    }
  ];

  return (
    <div
      className="card"
      style={{ marginTop: '14px', padding: '14px 16px', background: '#f8fafc', border: '1px solid #e2e8f0' }}
    >
      <div style={{ fontSize: '13px', fontWeight: 700, color: '#0f172a', marginBottom: '8px' }}>
        Exam Security &amp; Device Compatibility Checklist
      </div>
      <div style={{ display: 'grid', gap: '6px', fontSize: '12px' }}>
        {items.map((item) => (
          <div
            key={item.label}
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '8px',
              padding: '4px 0',
              borderBottom: '1px dashed #e2e8f0'
            }}
          >
            <span style={{ fontWeight: 600, color: '#334155' }}>
              {item.tone === 'info' ? 'ℹ ' : item.ok ? '✓ ' : '⏳ '}
              {item.label}
            </span>
            <span style={{ color: item.tone === 'info' ? '#0369a1' : item.ok ? '#166534' : '#b45309', textAlign: 'right' }}>
              {item.detail}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

