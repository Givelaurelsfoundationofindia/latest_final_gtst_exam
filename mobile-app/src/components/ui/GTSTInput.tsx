import React, { useState } from 'react';
import { StyleSheet, Text, TextInput, View, type TextInputProps } from 'react-native';
import { COLORS, FONTS, RADII } from '../../theme/tokens';

interface GTSTInputProps extends TextInputProps {
  label: string;
  hint?: string;
  error?: string;
}

export const GTSTInput: React.FC<GTSTInputProps> = ({
  label,
  hint,
  error,
  style,
  onFocus,
  onBlur,
  ...rest
}) => {
  const [focused, setFocused] = useState(false);

  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <TextInput
        placeholderTextColor={COLORS.inkFaint}
        style={[
          styles.input,
          focused && styles.inputFocused,
          Boolean(error) && styles.inputError,
          style,
        ]}
        onFocus={(e) => {
          setFocused(true);
          onFocus?.(e);
        }}
        onBlur={(e) => {
          setFocused(false);
          onBlur?.(e);
        }}
        {...rest}
      />
      {error ? (
        <Text style={[styles.hint, styles.hintError]}>{error}</Text>
      ) : hint ? (
        <Text style={styles.hint}>{hint}</Text>
      ) : null}
    </View>
  );
};

const styles = StyleSheet.create({
  field: {
    marginBottom: 16,
  },
  label: {
    fontFamily: FONTS.medium,
    fontSize: 12.5,
    fontWeight: '600',
    color: COLORS.ink,
    marginBottom: 6,
  },
  input: {
    width: '100%',
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderWidth: 1.5,
    borderColor: COLORS.border,
    borderRadius: RADII.md,
    fontSize: 15,
    color: COLORS.ink,
    backgroundColor: COLORS.white,
    minHeight: 48,
  },
  inputFocused: {
    borderColor: COLORS.blue,
  },
  inputError: {
    borderColor: COLORS.danger,
  },
  hint: {
    fontSize: 11.5,
    color: COLORS.inkFaint,
    marginTop: 5,
  },
  hintError: {
    color: COLORS.danger,
  },
});

