import React from 'react';
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { COLORS, FONTS, RADII } from '../../theme/tokens';

export type BadgeTone = 'success' | 'pending' | 'error' | 'info';

interface GTSTBadgeProps {
  label: string;
  tone?: BadgeTone;
  style?: StyleProp<ViewStyle>;
}

export const GTSTBadge: React.FC<GTSTBadgeProps> = ({ label, tone = 'pending', style }) => {
  const palette =
    tone === 'success'
      ? { bg: COLORS.successTint, fg: COLORS.success }
      : tone === 'error'
        ? { bg: COLORS.dangerTint, fg: COLORS.danger }
        : tone === 'info'
          ? { bg: COLORS.blueTint, fg: COLORS.blue }
          : { bg: COLORS.warningTint, fg: COLORS.warning };

  return (
    <View style={[styles.badge, { backgroundColor: palette.bg }, style]}>
      <Text style={[styles.text, { color: palette.fg }]}>{label}</Text>
    </View>
  );
};

const styles = StyleSheet.create({
  badge: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: RADII.pill,
    alignSelf: 'flex-start',
  },
  text: {
    fontFamily: FONTS.medium,
    fontSize: 12.5,
    fontWeight: '600',
  },
});

