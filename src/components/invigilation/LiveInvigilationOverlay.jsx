import React, { useState, useEffect, useRef } from 'react';

const STATUS_META = {
  CONNECTED: { label: 'Live Video Active', dot: '#16a34a', bg: '#f0fdf4', border: '#bbf7d0', text: '#166534' },
  CONNECTING: { label: 'Connecting Live Video...', dot: '#d97706', bg: '#fffbeb', border: '#fde68a', text: '#92400e' },
  RECONNECTING: { label: 'Reconnecting Video...', dot: '#d97706', bg: '#fffbeb', border: '#fde68a', text: '#92400e' },
  FAILED: { label: 'Video Offline (Exam Continues)', dot: '#dc2626', bg: '#fef2f2', border: '#fecaca', text: '#991b1b' },
  DISCONNECTED: { label: 'Camera Standby', dot: '#64748b', bg: '#f8fafc', border: '#e2e8f0', text: '#334155' }
};

function formatTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export default function LiveInvigilationOverlay({
  visible,
  privacyNotice,
  privacyAccepted,
  onAcceptPrivacyNotice,
  connectionStatus,
  cameraStatus,
  screenShareStatus = 'INACTIVE',
  screenShareSupported = true,
  screenShareReason = '',
  screenShareError = '',
  screenShareBusy = false,
  connectionQuality = 'UNKNOWN',
  onStartScreenShare,
  onStopScreenShare,
  onDismissScreenShareError,
  conversationExists,
  messages,
  unreadCount,
  onMarkMessagesViewed,
  onSendReply,
  sendingReply,
  replyError,
  activeCall,
  callActionBusy,
  callError,
  onAcceptCall,
  onDeclineCall,
  onEndCall,
  audioContainerRef,
  onRetryVideo
}) {
  const [showPrivacyModal, setShowPrivacyModal] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [draftReply, setDraftReply] = useState('');
  const messagesEndRef = useRef(null);

  useEffect(() => {
    if (chatOpen) {
      onMarkMessagesViewed?.();
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [chatOpen, messages?.length, onMarkMessagesViewed]);

  if (!visible) return null;

  const statusInfo = cameraStatus === 'DENIED' || cameraStatus === 'DISABLED' || cameraStatus === 'ERROR'
    ? { label: `Camera ${cameraStatus === 'DENIED' ? 'Permission Denied' : 'Disconnected'} (Exam Continues)`, dot: '#dc2626', bg: '#fef2f2', border: '#fecaca', text: '#991b1b' }
    : (STATUS_META[connectionStatus] || STATUS_META.DISCONNECTED);

  const handleReplySubmit = async (e) => {
    e.preventDefault();
    const trimmed = draftReply.trim();
    if (!trimmed || sendingReply || !conversationExists) return;
    const ok = await onSendReply(trimmed);
    if (ok) setDraftReply('');
  };

  const showConsentPrompt = !privacyAccepted || showPrivacyModal;
  const isCallRequested = activeCall?.call_status === 'REQUESTED';
  const isCallActive = activeCall?.call_status === 'ACTIVE' || activeCall?.call_status === 'ACCEPTED';

  return (
    <>
      {/* Hidden container for incoming 1-to-1 invigilator audio track */}
      <div ref={audioContainerRef} style={{ display: 'none' }} aria-hidden="true" />

      {/* Active Two-Way Audio Call Banner (Top Fixed) */}
      {isCallActive && (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: 'fixed',
            top: '12px',
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 9998,
            background: '#065f46',
            color: '#ffffff',
            padding: '10px 18px',
            borderRadius: '999px',
            boxShadow: '0 10px 25px rgba(0,0,0,0.22)',
            display: 'flex',
            alignItems: 'center',
            gap: '12px',
            fontSize: '13px',
            fontWeight: 600
          }}
        >
          <span
            style={{
              width: '10px',
              height: '10px',
              borderRadius: '50%',
              background: '#34d399',
              boxShadow: '0 0 0 4px rgba(52,211,153,0.3)',
              display: 'inline-block'
            }}
          />
          <span>Two-Way Invigilator Audio Active — Your Microphone Is On</span>
          <span
            style={{
              background: 'rgba(255,255,255,0.16)',
              color: '#ecfdf5',
              borderRadius: '999px',
              padding: '4px 10px',
              fontSize: '11px',
              fontWeight: 600
            }}
          >
            Invigilator ends call
          </span>
        </div>
      )}

      {/* Incoming Two-Way Audio Request Modal */}
      {isCallRequested && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="invig-audio-req-title"
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.55)',
            zIndex: 10000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '16px'
          }}
        >
          <div
            style={{
              background: '#ffffff',
              borderRadius: '14px',
              maxWidth: '440px',
              width: '100%',
              padding: '24px',
              boxShadow: '0 20px 40px rgba(0,0,0,0.25)',
              border: '2px solid #0284c7'
            }}
          >
            <div style={{ fontSize: '12px', fontWeight: 700, color: '#0284c7', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              Live Invigilator Request
            </div>
            <h3 id="invig-audio-req-title" style={{ margin: '6px 0 10px', fontSize: '18px', color: '#0f172a' }}>
              Incoming Two-Way Audio Call Request
            </h3>
            <p style={{ margin: '0 0 12px', fontSize: '14px', color: '#334155', lineHeight: 1.5 }}>
              An authorized examination invigilator is requesting to speak with you over two-way audio.
              Your microphone will only be activated if you click <strong>Accept &amp; Enable Mic</strong> and allow browser microphone access.
            </p>
            {callError && (
              <div style={{ background: '#fef2f2', color: '#991b1b', padding: '8px 12px', borderRadius: '8px', fontSize: '12px', marginBottom: '12px' }}>
                {callError}
              </div>
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '16px' }}>
              <button
                type="button"
                disabled={callActionBusy}
                onClick={onDeclineCall}
                style={{
                  background: '#f1f5f9',
                  color: '#334155',
                  border: '1px solid #cbd5e1',
                  borderRadius: '8px',
                  padding: '9px 16px',
                  fontSize: '13px',
                  fontWeight: 600,
                  cursor: callActionBusy ? 'not-allowed' : 'pointer'
                }}
              >
                Decline
              </button>
              <button
                type="button"
                disabled={callActionBusy}
                onClick={onAcceptCall}
                style={{
                  background: '#0284c7',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: '8px',
                  padding: '9px 16px',
                  fontSize: '13px',
                  fontWeight: 700,
                  cursor: callActionBusy ? 'not-allowed' : 'pointer'
                }}
              >
                {callActionBusy ? 'Connecting...' : 'Accept & Enable Mic'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Privacy & Monitoring Notice Modal */}
      {showConsentPrompt && privacyNotice && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="invig-privacy-title"
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.5)',
            zIndex: 9999,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '16px'
          }}
        >
          <div
            style={{
              background: '#ffffff',
              borderRadius: '14px',
              maxWidth: '500px',
              width: '100%',
              padding: '24px',
              boxShadow: '0 20px 40px rgba(0,0,0,0.22)',
              border: '1px solid #cbd5e1'
            }}
          >
            <div style={{ fontSize: '11px', fontWeight: 700, color: '#1d4ed8', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
              GTST+ Examination Transparency Notice
            </div>
            <h3 id="invig-privacy-title" style={{ margin: '6px 0 12px', fontSize: '18px', color: '#0f172a' }}>
              {privacyNotice.title || 'Live Examination Video Invigilation Notice'}
            </h3>
            <ul style={{ margin: '0 0 16px', paddingLeft: '18px', fontSize: '13px', color: '#334155', lineHeight: 1.6 }}>
              <li style={{ marginBottom: '6px' }}><strong>What is monitored:</strong> {privacyNotice.monitored}</li>
              <li style={{ marginBottom: '6px' }}><strong>Authorized access:</strong> {privacyNotice.access}</li>
              <li style={{ marginBottom: '6px' }}><strong>Microphone policy:</strong> {privacyNotice.audioPolicy}</li>
              <li><strong>Retention policy:</strong> {privacyNotice.retentionPolicy}</li>
            </ul>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
              <button
                type="button"
                onClick={() => {
                  onAcceptPrivacyNotice?.();
                  setShowPrivacyModal(false);
                }}
                style={{
                  background: '#1d4ed8',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: '8px',
                  padding: '9px 18px',
                  fontSize: '13px',
                  fontWeight: 700,
                  cursor: 'pointer'
                }}
              >
                {privacyAccepted ? 'Close Notice' : 'I Understand & Continue Exam'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bottom-Left Status Pill & Message Drawer Trigger */}
      <div
        style={{
          position: 'fixed',
          bottom: '14px',
          left: '14px',
          zIndex: 9990,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'flex-start',
          gap: '8px',
          maxWidth: '360px'
        }}
      >
        {chatOpen && (
          <div
            role="region"
            aria-label="Invigilator Messages"
            style={{
              width: '340px',
              maxWidth: 'calc(100vw - 28px)',
              background: '#ffffff',
              borderRadius: '12px',
              border: '1px solid #cbd5e1',
              boxShadow: '0 14px 32px rgba(15,23,42,0.18)',
              overflow: 'hidden',
              display: 'flex',
              flexDirection: 'column'
            }}
          >
            <div
              style={{
                background: '#0f172a',
                color: '#ffffff',
                padding: '10px 14px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                fontSize: '13px',
                fontWeight: 700
              }}
            >
              <span>Invigilator Communication</span>
              <button
                type="button"
                onClick={() => setChatOpen(false)}
                style={{
                  background: 'transparent',
                  color: '#cbd5e1',
                  border: 'none',
                  fontSize: '16px',
                  cursor: 'pointer',
                  lineHeight: 1
                }}
                aria-label="Close messages"
              >
                ×
              </button>
            </div>

            <div
              style={{
                maxHeight: '240px',
                minHeight: '140px',
                overflowY: 'auto',
                padding: '12px',
                background: '#f8fafc',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px'
              }}
            >
              {(!messages || messages.length === 0) ? (
                <div style={{ fontSize: '12px', color: '#64748b', textAlign: 'center', margin: 'auto 0' }}>
                  No messages from the invigilator yet. Only an authorized invigilator can start a conversation.
                </div>
              ) : (
                messages.map((msg) => {
                  const isAdmin = msg.sender_role === 'ADMIN';
                  return (
                    <div
                      key={msg.id}
                      style={{
                        alignSelf: isAdmin ? 'flex-start' : 'flex-end',
                        maxWidth: '85%',
                        background: isAdmin ? '#eff6ff' : '#0f172a',
                        color: isAdmin ? '#1e3a8a' : '#ffffff',
                        border: isAdmin ? '1px solid #bfdbfe' : 'none',
                        borderRadius: '10px',
                        padding: '8px 10px',
                        fontSize: '12.5px',
                        lineHeight: 1.45
                      }}
                    >
                      <div style={{ fontWeight: 700, fontSize: '10.5px', opacity: 0.8, marginBottom: '2px' }}>
                        {isAdmin ? 'Invigilator' : 'You'} • {formatTime(msg.created_at)}
                      </div>
                      <div>{msg.message_text}</div>
                    </div>
                  );
                })
              )}
              <div ref={messagesEndRef} />
            </div>

            {replyError && (
              <div style={{ background: '#fef2f2', color: '#991b1b', fontSize: '11.5px', padding: '6px 12px' }}>
                {replyError}
              </div>
            )}

            <form
              onSubmit={handleReplySubmit}
              style={{
                display: 'flex',
                borderTop: '1px solid #e2e8f0',
                padding: '8px',
                gap: '6px',
                background: '#ffffff'
              }}
            >
              <input
                type="text"
                value={draftReply}
                onChange={(e) => setDraftReply(e.target.value)}
                disabled={!conversationExists || sendingReply}
                placeholder={conversationExists ? 'Reply to invigilator...' : 'Invigilator must message first'}
                maxLength={1000}
                style={{
                  flex: 1,
                  fontSize: '12.5px',
                  padding: '7px 10px',
                  borderRadius: '6px',
                  border: '1px solid #cbd5e1',
                  outline: 'none'
                }}
              />
              <button
                type="submit"
                disabled={!conversationExists || sendingReply || !draftReply.trim()}
                style={{
                  background: conversationExists ? '#1d4ed8' : '#94a3b8',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: '6px',
                  padding: '7px 12px',
                  fontSize: '12px',
                  fontWeight: 700,
                  cursor: (!conversationExists || sendingReply || !draftReply.trim()) ? 'not-allowed' : 'pointer'
                }}
              >
                Send
              </button>
            </form>
          </div>
        )}

        {screenShareError && screenShareStatus !== 'ACTIVE' && (
          <div
            role="status"
            aria-live="polite"
            style={{
              maxWidth: '340px',
              background: screenShareStatus === 'UNAVAILABLE' ? '#f8fafc' : '#fef2f2',
              border: `1px solid ${screenShareStatus === 'UNAVAILABLE' ? '#cbd5e1' : '#fecaca'}`,
              color: screenShareStatus === 'UNAVAILABLE' ? '#334155' : '#991b1b',
              borderRadius: '10px',
              padding: '8px 12px',
              fontSize: '11px',
              fontWeight: 600,
              boxShadow: '0 4px 12px rgba(15,23,42,0.1)',
              display: 'flex',
              alignItems: 'flex-start',
              justifyContent: 'space-between',
              gap: '8px'
            }}
          >
            <span>{screenShareError}</span>
            {onDismissScreenShareError && (
              <button
                type="button"
                onClick={onDismissScreenShareError}
                aria-label="Dismiss screen sharing notice"
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: 'inherit',
                  fontWeight: 800,
                  cursor: 'pointer',
                  padding: '0 2px',
                  lineHeight: 1
                }}
              >
                ×
              </button>
            )}
          </div>
        )}

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            background: statusInfo.bg,
            border: `1px solid ${statusInfo.border}`,
            color: statusInfo.text,
            padding: '6px 12px',
            borderRadius: '999px',
            boxShadow: '0 4px 12px rgba(15,23,42,0.1)',
            fontSize: '12px',
            fontWeight: 600
          }}
        >
          <span
            style={{
              width: '8px',
              height: '8px',
              borderRadius: '50%',
              background: statusInfo.dot,
              display: 'inline-block'
            }}
          />
          <span>{statusInfo.label}</span>
          {connectionQuality && connectionQuality !== 'UNKNOWN' && (
            <span
              title={`WebRTC connection quality: ${connectionQuality}`}
              style={{
                fontSize: '10px',
                padding: '1px 6px',
                borderRadius: '999px',
                background: connectionQuality === 'POOR' || connectionQuality === 'LOST' ? '#fee2e2' : '#e2e8f0',
                color: connectionQuality === 'POOR' || connectionQuality === 'LOST' ? '#991b1b' : '#334155',
                fontWeight: 700
              }}
            >
              {connectionQuality}
            </span>
          )}

          {screenShareSupported ? (
            screenShareStatus === 'ACTIVE' ? (
              <button
                type="button"
                onClick={onStopScreenShare}
                disabled={screenShareBusy}
                title="Screen sharing is active"
                style={{
                  background: '#166534',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: '999px',
                  padding: '3px 10px',
                  fontSize: '11px',
                  fontWeight: 700,
                  cursor: screenShareBusy ? 'wait' : 'pointer'
                }}
              >
                {screenShareBusy ? 'Stopping...' : 'Screen Shared · Stop'}
              </button>
            ) : (
              <button
                type="button"
                onClick={onStartScreenShare}
                disabled={screenShareBusy || connectionStatus !== 'CONNECTED'}
                title={connectionStatus !== 'CONNECTED' ? 'Waiting for live room connection' : 'Explicitly share your screen with the invigilator'}
                style={{
                  background: screenShareStatus === 'DENIED' || screenShareStatus === 'INTERRUPTED' ? '#b45309' : '#2563eb',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: '999px',
                  padding: '3px 10px',
                  fontSize: '11px',
                  fontWeight: 700,
                  opacity: connectionStatus !== 'CONNECTED' ? 0.6 : 1,
                  cursor: (screenShareBusy || connectionStatus !== 'CONNECTED') ? 'not-allowed' : 'pointer'
                }}
              >
                {screenShareBusy
                  ? 'Starting...'
                  : screenShareStatus === 'DENIED'
                    ? 'Share My Screen (Retry)'
                    : screenShareStatus === 'INTERRUPTED'
                      ? 'Resume Screen Share'
                      : 'Share My Screen'}
              </button>
            )
          ) : (
            <span
              title={screenShareReason || 'Screen sharing is unavailable on mobile browsers'}
              style={{
                background: '#e2e8f0',
                color: '#475569',
                borderRadius: '999px',
                padding: '2px 8px',
                fontSize: '10px',
                fontWeight: 700
              }}
            >
              Screen N/A (Mobile)
            </span>
          )}

          {(connectionStatus === 'FAILED' ||
            connectionStatus === 'DISCONNECTED' ||
            connectionStatus === 'RECONNECTING' ||
            cameraStatus === 'DISABLED' ||
            cameraStatus === 'ERROR' ||
            cameraStatus === 'PERMISSION_DENIED' ||
            cameraStatus === 'UNAVAILABLE') &&
            onRetryVideo && (
            <button
              type="button"
              onClick={onRetryVideo}
              style={{
                background: '#ffffff',
                color: statusInfo.text,
                border: `1px solid ${statusInfo.border}`,
                borderRadius: '999px',
                padding: '2px 8px',
                fontSize: '11px',
                fontWeight: 700,
                cursor: 'pointer'
              }}
            >
              Reconnect
            </button>
          )}

          <button
            type="button"
            onClick={() => setChatOpen((prev) => !prev)}
            style={{
              background: unreadCount > 0 ? '#dc2626' : '#0f172a',
              color: '#ffffff',
              border: 'none',
              borderRadius: '999px',
              padding: '3px 10px',
              fontSize: '11px',
              fontWeight: 700,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '5px'
            }}
          >
            <span>Messages</span>
            {unreadCount > 0 && (
              <span
                style={{
                  background: '#ffffff',
                  color: '#dc2626',
                  borderRadius: '999px',
                  padding: '0 5px',
                  fontSize: '10px',
                  fontWeight: 800
                }}
              >
                {unreadCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setShowPrivacyModal(true)}
            title="View Invigilation Privacy Notice"
            style={{
              background: 'transparent',
              color: statusInfo.text,
              border: 'none',
              fontSize: '11px',
              textDecoration: 'underline',
              cursor: 'pointer',
              padding: '0 2px'
            }}
          >
            Privacy
          </button>
        </div>
      </div>
    </>
  );
}

