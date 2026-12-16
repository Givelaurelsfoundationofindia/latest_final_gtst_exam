import React, { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { COLORS, FONTS } from '../../theme/tokens';
import type { WaitingForStart } from '../../types';
import { formatCountdownHHMMSS } from '../../utils/examClock';
import { GTSTCard } from '../ui/GTSTCard';
import { GTSTHeader } from './GTSTHeader';
import { GTSTFooter } from './GTSTFooter';

const RESYNC_INTERVAL_MS = 8000;

interface ExamWaitingRoomProps {
  waitingForStart: WaitingForStart;
  onRefresh: () => void;
  examName?: string;
}

export const ExamWaitingRoom: React.FC<ExamWaitingRoomProps> = ({
  waitingForStart,
  onRefresh,
  examName,
}) => {
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);

  useEffect(() => {
    const offsetMs =
      new Date(waitingForStart.serverTime).getTime() - waitingForStart.fetchedAtClientMs;
    const targetMs = new Date(waitingForStart.examStartAt).getTime();

    const tick = () => {
      const left = Math.round((targetMs - (Date.now() + offsetMs)) / 1000);
      setSecondsLeft(Math.max(0, left));
    };
    tick();
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [waitingForStart]);

  useEffect(() => {
    const poll = setInterval(() => onRefresh(), RESYNC_INTERVAL_MS);
    return () => clearInterval(poll);
  }, [onRefresh]);

  useEffect(() => {
    if (secondsLeft === 0) onRefresh();
  }, [secondsLeft, onRefresh]);

  let startLabel = '';
  try {
    startLabel =
      new Date(waitingForStart.examStartAt).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: 'numeric',
        month: 'short',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
      }) + ' IST';
  } catch {
    startLabel = waitingForStart.examStartAt;
  }

  return (
    <View style={styles.root}>
      <GTSTHeader />
      <ScrollView contentContainerStyle={styles.body}>
        <GTSTCard style={styles.card}>
          <Text style={styles.title}>Your Exam Hasn&apos;t Started Yet</Text>
          <Text style={styles.subtitle}>
            {examName ? `${examName} is` : 'This exam is'} scheduled to start at{' '}
            <Text style={styles.bold}>{startLabel}</Text>. You&apos;re all checked in — please wait,
            the exam will begin automatically.
          </Text>
          <Text style={styles.countdown}>
            {secondsLeft === null ? '--:--' : formatCountdownHHMMSS(secondsLeft)}
          </Text>
          <Text style={styles.hint}>
            Do not close or leave this screen — it will move to your exam automatically.
          </Text>
        </GTSTCard>
      </ScrollView>
      <GTSTFooter />
    </View>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: COLORS.bg,
  },
  body: {
    flexGrow: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  card: {
    width: '100%',
    maxWidth: 480,
    padding: 28,
    alignItems: 'center',
  },
  title: {
    fontFamily: FONTS.bold,
    fontSize: 20,
    fontWeight: '700',
    color: COLORS.navy,
    textAlign: 'center',
  },
  subtitle: {
    marginTop: 10,
    fontSize: 14,
    lineHeight: 21,
    color: COLORS.inkMuted,
    textAlign: 'center',
  },
  bold: {
    fontWeight: '700',
    color: COLORS.navy,
  },
  countdown: {
    marginTop: 22,
    marginBottom: 8,
    fontFamily: FONTS.mono,
    fontSize: 38,
    fontWeight: '700',
    letterSpacing: 1,
    color: COLORS.navy,
    fontVariant: ['tabular-nums'],
  },
  hint: {
    fontSize: 12.5,
    color: COLORS.inkMuted,
    textAlign: 'center',
  },
});

