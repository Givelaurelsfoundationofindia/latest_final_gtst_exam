import React from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { COLORS, FONTS, SPACING } from '../../theme/tokens';
import { GTSTCard } from './GTSTCard';

interface GTSTLoaderProps {
  message?: string;
}

export const GTSTLoader: React.FC<GTSTLoaderProps> = ({ message = 'Loading…' }) => {
  return (
    <View style={styles.container}>
      <GTSTCard style={styles.card}>
        <ActivityIndicator size="large" color={COLORS.blue} />
        <Text style={styles.text}>{message}</Text>
      </GTSTCard>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: COLORS.bg,
    justifyContent: 'center',
    alignItems: 'center',
    padding: SPACING.lg,
  },
  card: {
    width: '100%',
    maxWidth: 360,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 36,
    paddingHorizontal: 24,
    gap: 14,
  },
  text: {
    fontFamily: FONTS.regular,
    fontSize: 14,
    color: COLORS.inkMuted,
    textAlign: 'center',
  },
});
