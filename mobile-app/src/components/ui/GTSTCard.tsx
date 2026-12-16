import React from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { COLORS, RADII, SHADOWS } from '../../theme/tokens';

interface GTSTCardProps {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
}

export const GTSTCard: React.FC<GTSTCardProps> = ({ children, style }) => {
  return <View style={[styles.card, style]}>{children}</View>;
};

const styles = StyleSheet.create({
  card: {
    backgroundColor: COLORS.card,
    borderWidth: 1,
    borderColor: COLORS.borderSoft,
    borderRadius: RADII.lg,
    padding: 20,
    ...SHADOWS.sm,
  },
});

