import React, { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useAuth } from '../context/AuthContext';
import { fetchMyResult } from '../services/examService';
import { GTSTHeader } from '../components/common/GTSTHeader';
import { GTSTFooter } from '../components/common/GTSTFooter';
import { GTSTCard } from '../components/ui/GTSTCard';
import { GTSTButton } from '../components/ui/GTSTButton';
import { COLORS, FONTS, RADII, SPACING } from '../theme/tokens';
import type { ExamResultResponse, RootStackParamList } from '../types';

type NavProp = NativeStackNavigationProp<RootStackParamList, 'Result'>;

export function ResultScreen() {
  const navigation = useNavigation<NavProp>();
  const { student, token } = useAuth();
  const [state, setState] = useState<{
    loading: boolean;
    error: string;
    data: ExamResultResponse | null;
  }>({ loading: true, error: '', data: null });

  useEffect(() => {
    if (!student || !token) return undefined;
    let cancelled = false;
    fetchMyResult(token)
      .then((data) => {
        if (!cancelled) setState({ loading: false, error: '', data });
      })
      .catch((error) => {
        if (!cancelled) {
          setState({
            loading: false,
            error:
              error instanceof Error
                ? error.message
                : 'Unable to load your result.',
            data: null,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [student, token]);

  if (!student) return null;

  const result = state.data?.published ? state.data.result : null;

  return (
    <View style={styles.root}>
      <GTSTHeader />
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.wrap}>
          <View style={styles.head}>
            <Text style={styles.title}>Examination Result</Text>
            <Text style={styles.subtitle}>
              {result?.examName || student.examName}
            </Text>
          </View>

          <GTSTCard style={styles.resultCard}>
            <Text style={styles.cap}>STUDENT</Text>
            <Text style={styles.studentName}>{student.name}</Text>
            <Text style={styles.studentMeta}>
              {student.registrationId} · Class {student.class}
            </Text>

            {state.loading ? (
              <Text style={styles.statusText}>Loading your result…</Text>
            ) : state.error ? (
              <Text style={styles.errText}>{state.error}</Text>
            ) : result ? (
              <View style={styles.scoreSection}>
                <Text style={styles.scoreBig}>
                  {result.totalScore} / {result.maxScore}
                </Text>
                <Text style={styles.pct}>{result.percentage}%</Text>

                <View style={styles.statGrid}>
                  <View style={styles.statMini}>
                    <Text style={styles.statNum}>{result.correctAnswers}</Text>
                    <Text style={styles.statCap}>CORRECT</Text>
                  </View>
                  <View style={styles.statMini}>
                    <Text style={styles.statNum}>{result.wrongAnswers}</Text>
                    <Text style={styles.statCap}>WRONG</Text>
                  </View>
                  <View style={styles.statMini}>
                    <Text style={styles.statNum}>{result.unanswered}</Text>
                    <Text style={styles.statCap}>UNANSWERED</Text>
                  </View>
                </View>
              </View>
            ) : (
              <Text style={styles.statusText}>
                {state.data?.submitted === false
                  ? 'No submitted examination was found for your account.'
                  : 'Your result has not been published yet. Results are released on the official portal once the administrator enables result publication.'}
              </Text>
            )}

            <GTSTButton
              title="Back to Profile"
              variant="secondary"
              onPress={() => navigation.navigate('Profile')}
              style={styles.backBtn}
            />
          </GTSTCard>
        </View>
        <GTSTFooter />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: COLORS.bg,
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'space-between',
  },
  wrap: {
    width: '100%',
    maxWidth: 680,
    alignSelf: 'center',
    paddingHorizontal: SPACING.base,
    paddingVertical: SPACING.xl,
  },
  head: {
    alignItems: 'center',
    marginBottom: SPACING.lg,
  },
  title: {
    fontSize: 22,
    fontWeight: '700',
    color: COLORS.navy,
    textAlign: 'center',
    marginBottom: 4,
  },
  subtitle: {
    fontSize: 13.5,
    color: COLORS.inkMuted,
    textAlign: 'center',
  },
  resultCard: {
    padding: SPACING.xl,
    alignItems: 'center',
  },
  cap: {
    fontSize: 11.5,
    fontWeight: '700',
    color: COLORS.inkFaint,
    letterSpacing: 0.5,
    marginBottom: 4,
  },
  studentName: {
    fontSize: 17,
    fontWeight: '700',
    color: COLORS.navy,
    marginBottom: 4,
  },
  studentMeta: {
    fontSize: 12.5,
    color: COLORS.inkMuted,
    fontFamily: FONTS.mono,
    marginBottom: SPACING.lg,
  },
  statusText: {
    fontSize: 14,
    color: COLORS.inkMuted,
    textAlign: 'center',
    lineHeight: 20,
    marginBottom: SPACING.lg,
  },
  errText: {
    fontSize: 14,
    color: COLORS.danger,
    textAlign: 'center',
    marginBottom: SPACING.lg,
  },
  scoreSection: {
    width: '100%',
    alignItems: 'center',
    marginBottom: SPACING.lg,
  },
  scoreBig: {
    fontSize: 32,
    fontWeight: '800',
    color: COLORS.navy,
  },
  pct: {
    fontSize: 13.5,
    color: COLORS.inkMuted,
    marginBottom: SPACING.base,
  },
  statGrid: {
    flexDirection: 'row',
    gap: SPACING.sm,
    width: '100%',
  },
  statMini: {
    flex: 1,
    backgroundColor: COLORS.bg,
    borderWidth: 1,
    borderColor: COLORS.borderSoft,
    borderRadius: RADII.md,
    paddingVertical: SPACING.md,
    alignItems: 'center',
  },
  statNum: {
    fontSize: 20,
    fontWeight: '700',
    color: COLORS.navy,
  },
  statCap: {
    fontSize: 10.5,
    fontWeight: '700',
    color: COLORS.inkMuted,
    marginTop: 2,
  },
  backBtn: {
    minWidth: 160,
  },
});

