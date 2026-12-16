import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { COLORS, FONTS, RADII } from '../../theme/tokens';
import { formatCountdownMMSS } from '../../utils/examClock';

interface GTSTExamTimerProps {
  label: string;
  seconds: number;
  lowThreshold?: number;
  criticalThreshold?: number;
}

export const GTSTExamTimer: React.FC<GTSTExamTimerProps> = ({
  label,
  seconds,
  lowThreshold = 10,
  criticalThreshold = 20,
}) => {
  const isCritical = seconds > 0 && seconds <= criticalThreshold;
  const isLow = seconds <= lowThreshold;

  return (
    <View
      accessibilityLabel={`${label} ${formatCountdownMMSS(seconds)}`}
      style={[
        styles.badge,
        isLow && styles.low,
        isCritical && styles.critical,
      ]}
    >
      <Text style={styles.label} numberOfLines={1}>
        {label}
      </Text>
      <Text style={[styles.value, (isLow || isCritical) && styles.valueCritical]}>
        {formatCountdownMMSS(seconds)}
      </Text>
    </View>
  );
};

const styles = StyleSheet.create({
  badge: {
    flex: 1,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    borderWidth: 1.5,
    borderColor: 'rgba(255, 255, 255, 0.18)',
    borderRadius: RADII.md,
    paddingVertical: 6,
    paddingHorizontal: 10,
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 0,
  },
  low: {
    backgroundColor: 'rgba(192, 57, 46, 0.22)',
    borderColor: 'rgba(255, 140, 120, 0.45)',
  },
  critical: {
    backgroundColor: 'rgba(192, 57, 46, 0.45)',
    borderColor: '#ff8c78',
  },
  label: {
    fontFamily: FONTS.medium,
    fontSize: 9,
    fontWeight: '700',
    textTransform: 'uppercase',
    color: '#d9e3f2',
    letterSpacing: 0.3,
  },
  value: {
    fontFamily: FONTS.mono,
    fontSize: 18,
    fontWeight: '700',
    color: COLORS.white,
    fontVariant: ['tabular-nums'],
    marginTop: 1,
  },
  valueCritical: {
    color: '#ffcfc7',
  },
});

