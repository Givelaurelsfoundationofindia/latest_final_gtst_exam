import React from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, type StyleProp, type ViewStyle } from 'react-native';
import { COLORS, FONTS, RADII, SHADOWS } from '../../theme/tokens';

export type GTSTButtonVariant = 'primary' | 'secondary' | 'success' | 'danger' | 'skip';
export type GTSTButtonSize = 'sm' | 'md' | 'lg';

interface GTSTButtonProps {
  title: string;
  onPress: () => void;
  variant?: GTSTButtonVariant;
  size?: GTSTButtonSize;
  disabled?: boolean;
  loading?: boolean;
  block?: boolean;
  style?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
}

export const GTSTButton: React.FC<GTSTButtonProps> = ({
  title,
  onPress,
  variant = 'primary',
  size = 'md',
  disabled = false,
  loading = false,
  block = false,
  style,
  accessibilityLabel,
}) => {
  const isDisabled = disabled || loading;

  const containerStyle = [
    styles.base,
    styles[size],
    variant === 'primary' && styles.primary,
    variant === 'secondary' && styles.secondary,
    variant === 'success' && styles.success,
    variant === 'danger' && styles.danger,
    variant === 'skip' && styles.skip,
    block && styles.block,
    isDisabled && (variant === 'primary' ? styles.primaryDisabled : styles.otherDisabled),
    style,
  ];

  const textColor =
    variant === 'secondary'
      ? COLORS.navy
      : variant === 'skip'
        ? COLORS.skipText
        : COLORS.white;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel || title}
      accessibilityState={{ disabled: isDisabled, busy: loading }}
      disabled={isDisabled}
      onPress={onPress}
      style={({ pressed }) => [
        ...containerStyle,
        pressed && !isDisabled ? styles.pressed : null,
      ]}
    >
      {loading ? (
        <ActivityIndicator color={textColor} size="small" />
      ) : (
        <Text
          style={[
            styles.text,
            size === 'sm' && styles.textSm,
            size === 'lg' && styles.textLg,
            { color: textColor },
          ]}
          numberOfLines={2}
        >
          {title}
        </Text>
      )}
    </Pressable>
  );
};

const styles = StyleSheet.create({
  base: {
    borderRadius: RADII.md,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    gap: 8,
    minHeight: 44,
  },
  sm: {
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: RADII.sm,
    minHeight: 38,
  },
  md: {
    paddingVertical: 12,
    paddingHorizontal: 20,
    minHeight: 46,
  },
  lg: {
    paddingVertical: 15,
    paddingHorizontal: 24,
    borderRadius: RADII.base,
    minHeight: 52,
  },
  block: {
    width: '100%',
  },
  primary: {
    backgroundColor: COLORS.blue,
    ...SHADOWS.primaryBtn,
  },
  primaryDisabled: {
    backgroundColor: COLORS.disabledPrimary,
    elevation: 0,
    shadowOpacity: 0,
  },
  secondary: {
    backgroundColor: COLORS.white,
    borderWidth: 1.5,
    borderColor: COLORS.border,
  },
  success: {
    backgroundColor: COLORS.success,
  },
  danger: {
    backgroundColor: COLORS.danger,
  },
  skip: {
    backgroundColor: COLORS.skipBg,
    borderWidth: 1,
    borderColor: COLORS.skipBorder,
  },
  otherDisabled: {
    opacity: 0.55,
  },
  pressed: {
    opacity: 0.9,
    transform: [{ translateY: 1 }],
  },
  text: {
    fontFamily: FONTS.bold,
    fontWeight: '700',
    fontSize: 14.5,
    textAlign: 'center',
  },
  textSm: {
    fontSize: 12.5,
  },
  textLg: {
    fontSize: 16,
  },
});

