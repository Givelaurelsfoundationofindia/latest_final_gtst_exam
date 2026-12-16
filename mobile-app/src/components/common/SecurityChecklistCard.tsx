import React from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import { COLORS, RADII } from '../../theme/tokens';
import type { ExamSettings } from '../../types';
import { getMobileScreenShareCapability } from '../../utils/screenShareSupport';

interface SecurityChecklistCardProps {
  examSettings: ExamSettings;
  cameraReady: boolean;
  micReady: boolean;
  fullscreenReady: boolean;
  fullscreenSupported: boolean;
  isOnline: boolean;
  liveEnabled: boolean;
  screenSharePreGranted: boolean;
}

export const SecurityChecklistCard: React.FC<SecurityChecklistCardProps> = ({
  examSettings,
  cameraReady,
  micReady,
  fullscreenReady,
  fullscreenSupported,
  isOnline,
  liveEnabled,
  screenSharePreGranted,
}) => {
  const screenCap = getMobileScreenShareCapability();
  const modeLabel =
    screenCap.monitoringPlatform === 'ANDROID_APP'
      ? 'Android Native App'
      : 'iOS Native App';

  const items = [
    {
      label: 'Monitoring Mode',
      ok: true,
      tone: Platform.OS === 'ios' ? 'info' : 'ok',
      detail: `${modeLabel} · ${screenCap.browserInfo.os}`,
    },
    {
      label: 'Camera Monitoring',
      ok: !examSettings.cameraRequired || cameraReady,
      detail: !examSettings.cameraRequired
        ? 'Optional'
        : cameraReady
          ? 'Ready'
          : 'Pending camera access',
    },
    {
      label: 'Microphone Check',
      ok: !examSettings.microphoneRequired || micReady,
      detail: !examSettings.microphoneRequired
        ? 'Optional'
        : micReady
          ? 'Audio detected'
          : 'Pending mic check',
    },
    {
      label: 'Screen Sharing Permission',
      ok: !liveEnabled || !screenCap.supported || screenSharePreGranted,
      tone: !screenCap.supported
        ? 'info'
        : !liveEnabled || screenSharePreGranted
          ? 'ok'
          : 'pending',
      detail: !screenCap.supported
        ? Platform.OS === 'ios'
          ? 'iOS App: unavailable without ReplayKit extension (webcam active)'
          : 'Requires Dev Build for MediaProjection (webcam active)'
        : !liveEnabled
          ? 'Compatible'
          : screenSharePreGranted
            ? 'Android MediaProjection authorized'
            : 'Required before starting — tap Allow Screen Share',
    },
    {
      label: 'Fullscreen & Focus Lock',
      ok: !examSettings.fullscreenRequired || !fullscreenSupported || fullscreenReady,
      tone: examSettings.fullscreenRequired && !fullscreenSupported ? 'info' : undefined,
      detail: examSettings.fullscreenRequired
        ? !fullscreenSupported
          ? 'Unsupported on iOS — app-focus monitoring active'
          : fullscreenReady
            ? 'Immersive fullscreen enabled'
            : 'Fullscreen required before starting'
        : 'App-state & clipboard protection active',
    },
    {
      label: 'Network Connection',
      ok: isOnline,
      detail: isOnline ? 'Online · auto-reconnect ready' : 'Offline · reconnect required',
    },
  ];

  return (
    <View style={styles.card}>
      <Text style={styles.title}>Exam Security &amp; Device Compatibility Checklist</Text>
      <View style={styles.list}>
        {items.map((item) => {
          const detailColor =
            item.tone === 'info'
              ? '#0369a1'
              : item.ok
                ? COLORS.success
                : COLORS.warning;
          const icon = item.tone === 'info' ? 'ℹ ' : item.ok ? '✓ ' : '⏳ ';
          return (
            <View key={item.label} style={styles.row}>
              <Text style={styles.label}>
                {icon}
                {item.label}
              </Text>
              <Text style={[styles.detail, { color: detailColor }]}>{item.detail}</Text>
            </View>
          );
        })}
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  card: {
    marginTop: 14,
    paddingHorizontal: 16,
    paddingVertical: 14,
    backgroundColor: '#f8fafc',
    borderWidth: 1,
    borderColor: '#e2e8f0',
    borderRadius: RADII.lg,
  },
  title: {
    fontSize: 13,
    fontWeight: '700',
    color: COLORS.navy,
    marginBottom: 8,
  },
  list: {
    gap: 6,
  },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 5,
    borderBottomWidth: 1,
    borderBottomColor: '#e2e8f0',
    borderStyle: 'dashed',
  },
  label: {
    fontSize: 12,
    fontWeight: '600',
    color: '#334155',
    flexShrink: 0,
  },
  detail: {
    flex: 1,
    fontSize: 11.5,
    fontWeight: '600',
    textAlign: 'right',
  },
});

