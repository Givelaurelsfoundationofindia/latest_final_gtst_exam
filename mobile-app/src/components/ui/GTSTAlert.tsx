import React from 'react';
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { COLORS, FONTS, RADII } from '../../theme/tokens';

export type AlertTone = 'warning' | 'danger' | 'info' | 'success';

interface GTSTAlertProps {
  message: string;
  tone?: AlertTone;
  onDismiss?: () => void;
  style?: StyleProp<ViewStyle>;
}

export const GTSTAlert: React.FC<GTSTAlertProps> = ({
  message,
  tone = 'warning',
  onDismiss,
  style,
}) => {
  const palette =
    tone === 'danger'
      ? { bg: COLORS.dangerTint, border: COLORS.dangerBorder, text: COLORS.dangerDark }
      : tone === 'info'
        ? { bg: COLORS.blueTint, border: COLORS.blueTintBorder, text: COLORS.navy }
        : tone === 'success'
          ? { bg: COLORS.successTint, border: COLORS.successBorder, text: COLORS.success }
          : { bg: COLORS.warningTint, border: COLORS.warningBorder, text: '#8a5309' };

  return (
    <View
      accessibilityRole="alert"
      style={[
        styles.box,
        { backgroundColor: palette.bg, borderColor: palette.border },
        style,
      ]}
    >
      <Text style={[styles.text, { color: palette.text }]}>{message}</Text>
      {onDismiss ? (
        <Pressable onPress={onDismiss} hitSlop={10} accessibilityLabel="Dismiss message">
          <Text style={[styles.dismiss, { color: palette.text }]}>×</Text>
        </Pressable>
      ) : null}
    </View>
  );
};

const styles = StyleSheet.create({
  box: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
    borderWidth: 1,
    borderRadius: RADII.md,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  text: {
    flex: 1,
    fontFamily: FONTS.regular,
    fontSize: 13.3,
    lineHeight: 19,
  },
  dismiss: {
    fontSize: 18,
    fontWeight: '700',
    lineHeight: 18,
  },
});

