import React, { useEffect, useRef, useState } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { COLORS, FONTS, RADII, SHADOWS } from '../../theme/tokens';
import type { InvigilationCall, InvigilationMessage, PrivacyNotice } from '../../types';
import { GTSTButton } from '../ui/GTSTButton';

const STATUS_META: Record<
  string,
  { label: string; dot: string; bg: string; border: string; text: string }
> = {
  CONNECTED: { label: 'Live Video Active', dot: '#16a34a', bg: '#f0fdf4', border: '#bbf7d0', text: '#166534' },
  CONNECTING: { label: 'Connecting Live Video...', dot: '#d97706', bg: '#fffbeb', border: '#fde68a', text: '#92400e' },
  RECONNECTING: { label: 'Reconnecting Video...', dot: '#d97706', bg: '#fffbeb', border: '#fde68a', text: '#92400e' },
  FAILED: { label: 'Video Offline (Exam Continues)', dot: '#dc2626', bg: '#fef2f2', border: '#fecaca', text: '#991b1b' },
  DISCONNECTED: { label: 'Camera Standby', dot: '#64748b', bg: '#f8fafc', border: '#e2e8f0', text: '#334155' },
};

function formatMsgTime(iso?: string): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

interface LiveInvigilationOverlayProps {
  visible: boolean;
  privacyNotice: PrivacyNotice | null;
  privacyAccepted: boolean;
  onAcceptPrivacyNotice: () => void;
  connectionStatus: string;
  cameraStatus: string;
  screenShareStatus: string;
  screenShareSupported: boolean;
  screenShareReason: string;
  screenShareError: string;
  screenShareBusy: boolean;
  connectionQuality: string;
  onStartScreenShare: () => void;
  onStopScreenShare: () => void;
  onDismissScreenShareError: () => void;
  conversationExists: boolean;
  messages: InvigilationMessage[];
  unreadCount: number;
  onMarkMessagesViewed: () => void;
  onSendReply: (text: string) => Promise<boolean>;
  sendingReply: boolean;
  replyError: string;
  activeCall: InvigilationCall | null;
  callActionBusy: boolean;
  callError: string;
  onAcceptCall: () => void;
  onDeclineCall: () => void;
  onEndCall: () => void;
  onRetryVideo: () => void;
}

export const LiveInvigilationOverlay: React.FC<LiveInvigilationOverlayProps> = ({
  visible,
  privacyNotice,
  privacyAccepted,
  onAcceptPrivacyNotice,
  connectionStatus,
  cameraStatus,
  screenShareStatus,
  screenShareSupported,
  screenShareReason,
  screenShareError,
  screenShareBusy,
  connectionQuality,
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
  onRetryVideo,
}) => {
  const insets = useSafeAreaInsets();
  const [showPrivacyModal, setShowPrivacyModal] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [draftReply, setDraftReply] = useState('');
  const scrollRef = useRef<ScrollView | null>(null);

  useEffect(() => {
    if (chatOpen) {
      onMarkMessagesViewed();
      setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 80);
    }
  }, [chatOpen, messages.length, onMarkMessagesViewed]);

  if (!visible) return null;

  const statusInfo =
    cameraStatus === 'DENIED' || cameraStatus === 'DISABLED' || cameraStatus === 'ERROR'
      ? {
          label: `Camera ${cameraStatus === 'DENIED' ? 'Denied' : 'Disconnected'}`,
          dot: '#dc2626',
          bg: '#fef2f2',
          border: '#fecaca',
          text: '#991b1b',
        }
      : STATUS_META[connectionStatus] || STATUS_META.DISCONNECTED;

  const showConsentPrompt = (!privacyAccepted || showPrivacyModal) && Boolean(privacyNotice);
  const isCallRequested = activeCall?.call_status === 'REQUESTED';
  const isCallActive = activeCall?.call_status === 'ACTIVE' || activeCall?.call_status === 'ACCEPTED';

  const handleReplySubmit = async () => {
    const trimmed = draftReply.trim();
    if (!trimmed || sendingReply || !conversationExists) return;
    const ok = await onSendReply(trimmed);
    if (ok) setDraftReply('');
  };

  return (
    <>
      {isCallActive ? (
        <View style={[styles.callBanner, { top: Math.max(insets.top, 8) + 6 }]}>
          <View style={styles.callDot} />
          <Text style={styles.callBannerText} numberOfLines={2}>
            Two-Way Invigilator Audio Active — Mic On (Invigilator ends call)
          </Text>
        </View>
      ) : null}

      <Modal visible={isCallRequested} transparent animationType="fade" statusBarTranslucent>
        <View style={styles.modalOverlay}>
          <View style={[styles.modalCard, { borderWidth: 2, borderColor: '#0284c7' }]}>
            <Text style={styles.modalEyebrow}>LIVE INVIGILATOR REQUEST</Text>
            <Text style={styles.modalTitle}>Incoming Two-Way Audio Call Request</Text>
            <Text style={styles.modalBody}>
              An authorized examination invigilator is requesting to speak with you over two-way audio.
              Your microphone will only be activated if you tap Accept &amp; Enable Mic.
            </Text>
            {callError ? <Text style={styles.errorInline}>{callError}</Text> : null}
            <View style={styles.modalActions}>
              <GTSTButton
                title="Decline"
                variant="secondary"
                size="sm"
                disabled={callActionBusy}
                onPress={onDeclineCall}
                style={{ flex: 1 }}
              />
              <GTSTButton
                title={callActionBusy ? 'Connecting...' : 'Accept & Enable Mic'}
                variant="primary"
                size="sm"
                disabled={callActionBusy}
                onPress={onAcceptCall}
                style={{ flex: 1.4 }}
              />
            </View>
          </View>
        </View>
      </Modal>

      <Modal visible={showConsentPrompt} transparent animationType="fade" statusBarTranslucent>
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <Text style={[styles.modalEyebrow, { color: COLORS.blue }]}>
              GTST+ EXAMINATION TRANSPARENCY NOTICE
            </Text>
            <Text style={styles.modalTitle}>
              {privacyNotice?.title || 'Live Examination Video Invigilation Notice'}
            </Text>
            <ScrollView style={{ maxHeight: 280 }} showsVerticalScrollIndicator={false}>
              <View style={styles.privacyList}>
                <Text style={styles.privacyItem}>
                  <Text style={styles.bold}>What is monitored: </Text>
                  {privacyNotice?.monitored}
                </Text>
                <Text style={styles.privacyItem}>
                  <Text style={styles.bold}>Authorized access: </Text>
                  {privacyNotice?.access}
                </Text>
                <Text style={styles.privacyItem}>
                  <Text style={styles.bold}>Microphone policy: </Text>
                  {privacyNotice?.audioPolicy}
                </Text>
                <Text style={styles.privacyItem}>
                  <Text style={styles.bold}>Retention policy: </Text>
                  {privacyNotice?.retentionPolicy}
                </Text>
              </View>
            </ScrollView>
            <View style={{ marginTop: 14 }}>
              <GTSTButton
                title={privacyAccepted ? 'Close Notice' : 'I Understand & Continue Exam'}
                variant="primary"
                block
                onPress={() => {
                  onAcceptPrivacyNotice();
                  setShowPrivacyModal(false);
                }}
              />
            </View>
          </View>
        </View>
      </Modal>

      <Modal visible={chatOpen} transparent animationType="slide" statusBarTranslucent onRequestClose={() => setChatOpen(false)}>
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={styles.chatOverlay}
        >
          <View style={[styles.chatSheet, { paddingBottom: Math.max(insets.bottom, 10) }]}>
            <View style={styles.chatHeader}>
              <Text style={styles.chatHeaderTitle}>Invigilator Communication</Text>
              <Pressable onPress={() => setChatOpen(false)} hitSlop={10}>
                <Text style={styles.chatClose}>×</Text>
              </Pressable>
            </View>

            <ScrollView
              ref={scrollRef}
              style={styles.chatBody}
              contentContainerStyle={styles.chatBodyContent}
            >
              {messages.length === 0 ? (
                <Text style={styles.chatEmpty}>
                  No messages from the invigilator yet. Only an authorized invigilator can start a conversation.
                </Text>
              ) : (
                messages.map((msg) => {
                  const isAdmin = msg.sender_role === 'ADMIN';
                  return (
                    <View
                      key={msg.id}
                      style={[styles.bubble, isAdmin ? styles.bubbleAdmin : styles.bubbleStudent]}
                    >
                      <Text style={[styles.bubbleMeta, isAdmin ? styles.metaAdmin : styles.metaStudent]}>
                        {isAdmin ? 'Invigilator' : 'You'} • {formatMsgTime(msg.created_at)}
                      </Text>
                      <Text style={[styles.bubbleText, isAdmin ? styles.textAdmin : styles.textStudent]}>
                        {msg.message_text}
                      </Text>
                    </View>
                  );
                })
              )}
            </ScrollView>

            {replyError ? <Text style={styles.replyError}>{replyError}</Text> : null}

            <View style={styles.chatInputRow}>
              <TextInput
                value={draftReply}
                onChangeText={setDraftReply}
                editable={conversationExists && !sendingReply}
                placeholder={conversationExists ? 'Reply to invigilator...' : 'Invigilator must message first'}
                placeholderTextColor={COLORS.inkFaint}
                maxLength={1000}
                style={styles.chatInput}
              />
              <GTSTButton
                title="Send"
                size="sm"
                disabled={!conversationExists || sendingReply || !draftReply.trim()}
                onPress={handleReplySubmit}
              />
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <View style={[styles.dockWrap, { bottom: Math.max(insets.bottom, 8) + 4 }]}>
        {screenShareError && screenShareStatus !== 'ACTIVE' ? (
          <View
            style={[
              styles.ssErrorBox,
              screenShareStatus === 'UNAVAILABLE' && styles.ssInfoBox,
            ]}
          >
            <Text
              style={[
                styles.ssErrorText,
                screenShareStatus === 'UNAVAILABLE' && { color: '#334155' },
              ]}
            >
              {screenShareError}
            </Text>
            <Pressable onPress={onDismissScreenShareError} hitSlop={8}>
              <Text style={styles.ssDismiss}>×</Text>
            </Pressable>
          </View>
        ) : null}

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={[
            styles.pill,
            { backgroundColor: statusInfo.bg, borderColor: statusInfo.border },
          ]}
        >
          <View style={[styles.dot, { backgroundColor: statusInfo.dot }]} />
          <Text style={[styles.pillLabel, { color: statusInfo.text }]}>{statusInfo.label}</Text>

          {connectionQuality && connectionQuality !== 'UNKNOWN' ? (
            <View
              style={[
                styles.qualityPill,
                (connectionQuality === 'POOR' || connectionQuality === 'LOST') && styles.qualityBad,
              ]}
            >
              <Text style={styles.qualityText}>{connectionQuality}</Text>
            </View>
          ) : null}

          {screenShareSupported ? (
            screenShareStatus === 'ACTIVE' ? (
              <View style={[styles.chipBtn, { backgroundColor: '#166534' }]}>
                <Text style={styles.chipBtnText}>Screen Shared</Text>
              </View>
            ) : (
              <Pressable
                onPress={onStartScreenShare}
                disabled={screenShareBusy || connectionStatus !== 'CONNECTED'}
                style={[
                  styles.chipBtn,
                  {
                    backgroundColor:
                      screenShareStatus === 'DENIED' || screenShareStatus === 'INTERRUPTED'
                        ? '#b45309'
                        : '#2563eb',
                    opacity: connectionStatus !== 'CONNECTED' ? 0.6 : 1,
                  },
                ]}
              >
                <Text style={styles.chipBtnText}>
                  {screenShareBusy
                    ? 'Starting...'
                    : screenShareStatus === 'DENIED'
                      ? 'Retry Screen Share'
                      : screenShareStatus === 'INTERRUPTED'
                        ? 'Resume Screen Share'
                        : 'Share Screen'}
                </Text>
              </Pressable>
            )
          ) : (
            <View style={styles.naPill}>
              <Text style={styles.naText} numberOfLines={1}>
                {Platform.OS === 'ios' ? 'Screen N/A (iOS)' : 'Screen N/A'}
              </Text>
            </View>
          )}

          {['FAILED', 'DISCONNECTED', 'RECONNECTING'].includes(connectionStatus) ||
          ['DISABLED', 'ERROR', 'DENIED'].includes(cameraStatus) ? (
            <Pressable onPress={onRetryVideo} style={[styles.reconnectBtn, { borderColor: statusInfo.border }]}>
              <Text style={[styles.reconnectText, { color: statusInfo.text }]}>Reconnect</Text>
            </Pressable>
          ) : null}

          <Pressable
            onPress={() => setChatOpen(true)}
            style={[styles.chipBtn, { backgroundColor: unreadCount > 0 ? '#dc2626' : COLORS.navy }]}
          >
            <Text style={styles.chipBtnText}>
              Messages{unreadCount > 0 ? ` (${unreadCount})` : ''}
            </Text>
          </Pressable>

          <Pressable onPress={() => setShowPrivacyModal(true)} hitSlop={8}>
            <Text style={[styles.privacyLink, { color: statusInfo.text }]}>Privacy</Text>
          </Pressable>
        </ScrollView>
      </View>
    </>
  );
};

const styles = StyleSheet.create({
  dockWrap: {
    position: 'absolute',
    left: 10,
    right: 10,
    zIndex: 990,
    gap: 6,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: RADII.pill,
    borderWidth: 1,
    ...SHADOWS.md,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  pillLabel: {
    fontSize: 12,
    fontWeight: '700',
  },
  qualityPill: {
    backgroundColor: '#e2e8f0',
    borderRadius: RADII.pill,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  qualityBad: {
    backgroundColor: '#fee2e2',
  },
  qualityText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#334155',
  },
  chipBtn: {
    borderRadius: RADII.pill,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  chipBtnText: {
    color: COLORS.white,
    fontSize: 11,
    fontWeight: '700',
  },
  naPill: {
    backgroundColor: '#e2e8f0',
    borderRadius: RADII.pill,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  naText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#475569',
  },
  reconnectBtn: {
    backgroundColor: COLORS.white,
    borderWidth: 1,
    borderRadius: RADII.pill,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  reconnectText: {
    fontSize: 11,
    fontWeight: '700',
  },
  privacyLink: {
    fontSize: 11,
    fontWeight: '600',
    textDecorationLine: 'underline',
    paddingHorizontal: 4,
  },
  ssErrorBox: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#fef2f2',
    borderWidth: 1,
    borderColor: '#fecaca',
    borderRadius: RADII.base,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  ssInfoBox: {
    backgroundColor: '#f8fafc',
    borderColor: '#cbd5e1',
  },
  ssErrorText: {
    flex: 1,
    fontSize: 11.5,
    fontWeight: '600',
    color: '#991b1b',
  },
  ssDismiss: {
    fontSize: 16,
    fontWeight: '700',
    color: '#991b1b',
  },
  callBanner: {
    position: 'absolute',
    left: 14,
    right: 14,
    zIndex: 1000,
    backgroundColor: '#065f46',
    borderRadius: RADII.pill,
    paddingHorizontal: 14,
    paddingVertical: 9,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    ...SHADOWS.lg,
  },
  callDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: '#34d399',
  },
  callBannerText: {
    flex: 1,
    color: COLORS.white,
    fontSize: 12.5,
    fontWeight: '700',
  },
  endCallBtn: {
    backgroundColor: '#dc2626',
    borderRadius: RADII.pill,
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  endCallText: {
    color: COLORS.white,
    fontSize: 11.5,
    fontWeight: '700',
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.55)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 18,
  },
  modalCard: {
    width: '100%',
    maxWidth: 460,
    backgroundColor: COLORS.white,
    borderRadius: 14,
    padding: 22,
    ...SHADOWS.lg,
  },
  modalEyebrow: {
    fontSize: 11,
    fontWeight: '700',
    color: '#0284c7',
    letterSpacing: 0.6,
  },
  modalTitle: {
    fontFamily: FONTS.bold,
    fontSize: 17.5,
    fontWeight: '700',
    color: COLORS.navy,
    marginTop: 6,
    marginBottom: 10,
  },
  modalBody: {
    fontSize: 13.5,
    color: '#334155',
    lineHeight: 20,
    marginBottom: 12,
  },
  errorInline: {
    backgroundColor: '#fef2f2',
    color: '#991b1b',
    padding: 8,
    borderRadius: 8,
    fontSize: 12,
    marginBottom: 10,
  },
  modalActions: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 10,
  },
  privacyList: {
    gap: 8,
  },
  privacyItem: {
    fontSize: 13,
    color: '#334155',
    lineHeight: 19,
  },
  bold: {
    fontWeight: '700',
    color: COLORS.navy,
  },
  chatOverlay: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.45)',
    justifyContent: 'flex-end',
  },
  chatSheet: {
    backgroundColor: COLORS.white,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    maxHeight: '78%',
    minHeight: 340,
    overflow: 'hidden',
  },
  chatHeader: {
    backgroundColor: COLORS.navy,
    paddingHorizontal: 16,
    paddingVertical: 12,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  chatHeaderTitle: {
    color: COLORS.white,
    fontSize: 14,
    fontWeight: '700',
  },
  chatClose: {
    color: '#cbd5e1',
    fontSize: 22,
    fontWeight: '700',
    lineHeight: 22,
  },
  chatBody: {
    flex: 1,
    backgroundColor: '#f8fafc',
  },
  chatBodyContent: {
    padding: 14,
    gap: 8,
    flexGrow: 1,
  },
  chatEmpty: {
    fontSize: 12.5,
    color: COLORS.inkMuted,
    textAlign: 'center',
    marginTop: 40,
  },
  bubble: {
    maxWidth: '85%',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  bubbleAdmin: {
    alignSelf: 'flex-start',
    backgroundColor: '#eff6ff',
    borderWidth: 1,
    borderColor: '#bfdbfe',
  },
  bubbleStudent: {
    alignSelf: 'flex-end',
    backgroundColor: COLORS.navy,
  },
  bubbleMeta: {
    fontSize: 10.5,
    fontWeight: '700',
    marginBottom: 2,
  },
  metaAdmin: {
    color: '#1e3a8a',
  },
  metaStudent: {
    color: '#cbd5e1',
  },
  bubbleText: {
    fontSize: 13,
    lineHeight: 19,
  },
  textAdmin: {
    color: '#1e3a8a',
  },
  textStudent: {
    color: COLORS.white,
  },
  replyError: {
    backgroundColor: '#fef2f2',
    color: '#991b1b',
    fontSize: 12,
    paddingHorizontal: 14,
    paddingVertical: 6,
  },
  chatInputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 10,
    borderTopWidth: 1,
    borderTopColor: '#e2e8f0',
    backgroundColor: COLORS.white,
  },
  chatInput: {
    flex: 1,
    borderWidth: 1,
    borderColor: '#cbd5e1',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13.5,
    color: COLORS.ink,
  },
});

