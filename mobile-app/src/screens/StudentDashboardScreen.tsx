import React, { useCallback, useEffect, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useAuth } from '../context/AuthContext';
import { useSystemCheck } from '../context/SystemCheckContext';
import { useBranding } from '../context/BrandingContext';
import { usePreventBackNavigation } from '../hooks/usePreventBackNavigation';
import { fetchExamInfo, fetchMyResult } from '../services/examService';
import { SECTION_META } from '../utils/constants';
import { GTSTHeader } from '../components/common/GTSTHeader';
import { GTSTFooter } from '../components/common/GTSTFooter';
import { GTSTCard } from '../components/ui/GTSTCard';
import { GTSTButton } from '../components/ui/GTSTButton';
import { GTSTAlert } from '../components/ui/GTSTAlert';
import { COLORS, RADII, SPACING } from '../theme/tokens';
import type { ExamInfo, RootStackParamList, SubjectSummary } from '../types';

type NavProp = NativeStackNavigationProp<RootStackParamList, 'StudentDashboard'>;

export function StudentDashboardScreen() {
  const navigation = useNavigation<NavProp>();
  const { student, token } = useAuth();
  const { resetSystemCheck } = useSystemCheck();
  const { examName } = useBranding();
  const { width } = useWindowDimensions();
  usePreventBackNavigation();

  const [agreed, setAgreed] = useState(false);
  const [examInfo, setExamInfo] = useState<{
    exam: ExamInfo;
    subjects: SubjectSummary[];
  } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [completed, setCompleted] = useState(false);
  const [completionLoaded, setCompletionLoaded] = useState(false);
  const [reloading, setReloading] = useState(false);

  const loadDashboard = useCallback(async () => {
    if (!student || !token) return;
    setReloading(true);
    setLoadError(null);
    setCompletionLoaded(false);

    try {
      const res = await fetchMyResult(token);
      setCompleted(!!res.submitted);
    } catch {
      // Non-fatal: dashboard still loads exam info.
    } finally {
      setCompletionLoaded(true);
    }

    try {
      const info = await fetchExamInfo(token);
      setExamInfo(info);
    } catch (error) {
      setLoadError(
        error instanceof Error ? error.message : 'Unable to load exam details.'
      );
    } finally {
      setReloading(false);
    }
  }, [student, token]);

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard]);

  if (!student) {
    return null;
  }

  const handleStart = () => {
    resetSystemCheck();
    navigation.reset({ index: 0, routes: [{ name: 'SystemCheck' }] });
  };

  const totalMinutes = examInfo
    ? Math.round(examInfo.exam.totalDurationSeconds / 60)
    : null;

  const instructions = examInfo
    ? [
        `Total examination duration is ${totalMinutes} minutes.`,
        `The examination contains ${examInfo.exam.totalQuestions} questions across ${examInfo.subjects.length} sections.`,
        `Each question has a fixed ${examInfo.exam.secondsPerQuestion}-second timer and advances automatically once time expires.`,
        `The examination carries ${examInfo.exam.totalMarks} marks in total. There is no negative marking.`,
        'Questions follow a fixed sequence. Once you continue, you cannot return to a question.',
        'If you refresh or reconnect, your saved progress and remaining time will be restored.',
        'Use one device for your exam. Another device cannot take over your active session.',
        'Ensure your internet connectivity remains stable throughout.',
        'The examination will be automatically submitted when time expires.',
      ]
    : [];

  const isWide = width >= 860;

  return (
    <View style={styles.root}>
      <GTSTHeader onProfilePress={() => navigation.navigate('Profile')} />
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.pageWrap}>
          <View style={styles.pageHead}>
            <Text style={styles.title}>{examName} Student Portal</Text>
            <Text style={styles.subtitle}>
              Review your exam details and instructions carefully before you begin.
            </Text>
          </View>

          {loadError && !examInfo ? (
            <GTSTCard style={styles.errorCard}>
              <Text style={styles.errorText}>{loadError}</Text>
              <Text style={styles.errorHint}>
                Exam details must load before you begin. Please reload to retry.
              </Text>
              <GTSTButton
                title={reloading ? 'Reloading…' : 'Retry'}
                onPress={() => {
                  void loadDashboard();
                }}
                variant="secondary"
                size="sm"
                loading={reloading}
                style={styles.retryBtn}
              />
            </GTSTCard>
          ) : null}

          <View style={[styles.dashGrid, isWide && styles.dashGridWide]}>
            <GTSTCard style={[styles.infoCard, isWide && styles.leftCol]}>
              <Text style={styles.cardHeading}>📋 Important Instructions</Text>

              {examInfo ? (
                <View style={styles.instructionsList}>
                  {instructions.map((text, idx) => (
                    <View key={idx} style={styles.instructionRow}>
                      <View style={styles.numBadge}>
                        <Text style={styles.numText}>{idx + 1}</Text>
                      </View>
                      <Text style={styles.instructionText}>{text}</Text>
                    </View>
                  ))}
                </View>
              ) : (
                <Text style={styles.muted}>Loading exam instructions…</Text>
              )}

              {completed ? (
                <GTSTAlert
                  tone="info"
                  message="Your examination has been completed and submitted."
                  style={styles.completedNotice}
                />
              ) : (
                <Pressable
                  style={styles.checkRow}
                  onPress={() => setAgreed((prev) => !prev)}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: agreed }}
                >
                  <View style={[styles.checkbox, agreed && styles.checkboxChecked]}>
                    {agreed ? <Text style={styles.checkmark}>✓</Text> : null}
                  </View>
                  <Text style={styles.checkLabel}>
                    I have read and understood all examination instructions.
                  </Text>
                </Pressable>
              )}

              <GTSTButton
                title={completed ? 'View Completion' : 'Start Examination'}
                onPress={
                  completed
                    ? () => navigation.reset({ index: 0, routes: [{ name: 'Success' }] })
                    : handleStart
                }
                disabled={
                  !completionLoaded || (!completed && (!agreed || !examInfo))
                }
                size="lg"
                block
              />
            </GTSTCard>

            <GTSTCard style={[styles.infoCard, isWide && styles.rightCol]}>
              <Text style={styles.cardHeading}>🗂️ Exam Information</Text>

              {examInfo ? (
                <>
                  <View style={styles.statGrid}>
                    <View style={styles.statMini}>
                      <Text style={styles.statNum}>{totalMinutes}</Text>
                      <Text style={styles.statCap}>MINUTES</Text>
                    </View>
                    <View style={styles.statMini}>
                      <Text style={styles.statNum}>{examInfo.exam.totalQuestions}</Text>
                      <Text style={styles.statCap}>QUESTIONS</Text>
                    </View>
                    <View style={styles.statMini}>
                      <Text style={styles.statNum}>{examInfo.exam.totalMarks}</Text>
                      <Text style={styles.statCap}>MARKS</Text>
                    </View>
                  </View>

                  <View style={styles.patternList}>
                    {examInfo.subjects.map((subject) => {
                      const meta = SECTION_META.find(
                        (m) => m.key === subject.subjectKey
                      );
                      return (
                        <View key={subject.subjectKey} style={styles.patternRow}>
                          <Text style={styles.patternName}>
                            {meta?.icon || '•'} {subject.subjectName}
                          </Text>
                          <Text style={styles.patternMeta}>
                            {subject.questionCount} Q ·{' '}
                            {Math.round(subject.durationSeconds / 60)} min
                          </Text>
                        </View>
                      );
                    })}
                  </View>
                </>
              ) : (
                <Text style={styles.muted}>Loading exam details…</Text>
              )}

              <View style={styles.examMetaFooter}>
                <Text style={styles.examMetaTitle}>{student.examName}</Text>
                <Text style={styles.examMetaSub}>Class {student.class}</Text>
                <Text style={styles.examMetaSub}>
                  Scheduled: {student.examDate}
                </Text>
              </View>
            </GTSTCard>
          </View>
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
  pageWrap: {
    width: '100%',
    maxWidth: 1100,
    alignSelf: 'center',
    paddingHorizontal: SPACING.base,
    paddingVertical: SPACING.xl,
  },
  pageHead: {
    marginBottom: SPACING.lg,
  },
  title: {
    fontSize: 22,
    fontWeight: '700',
    color: COLORS.navy,
    marginBottom: 4,
  },
  subtitle: {
    fontSize: 13.5,
    color: COLORS.inkMuted,
  },
  errorCard: {
    padding: SPACING.base,
    marginBottom: SPACING.base,
  },
  errorText: {
    color: COLORS.danger,
    fontSize: 14,
    fontWeight: '600',
    marginBottom: 4,
  },
  errorHint: {
    fontSize: 12.5,
    color: COLORS.inkMuted,
    marginBottom: SPACING.sm,
  },
  retryBtn: {
    alignSelf: 'flex-start',
  },
  dashGrid: {
    gap: SPACING.base,
  },
  dashGridWide: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  infoCard: {
    padding: SPACING.lg,
  },
  leftCol: {
    flex: 1.4,
  },
  rightCol: {
    flex: 1,
  },
  cardHeading: {
    fontSize: 16.5,
    fontWeight: '700',
    color: COLORS.navy,
    marginBottom: SPACING.md,
  },
  instructionsList: {
    gap: SPACING.sm + 2,
    marginBottom: SPACING.base,
  },
  instructionRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: SPACING.sm + 2,
  },
  numBadge: {
    width: 22,
    height: 22,
    borderRadius: RADII.pill,
    backgroundColor: COLORS.blueTint,
    borderWidth: 1,
    borderColor: COLORS.blueTintBorder,
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 1,
  },
  numText: {
    fontSize: 11.5,
    fontWeight: '700',
    color: COLORS.blue,
  },
  instructionText: {
    flex: 1,
    fontSize: 13.5,
    lineHeight: 20,
    color: COLORS.ink,
  },
  completedNotice: {
    marginBottom: SPACING.base,
  },
  checkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.sm + 2,
    marginVertical: SPACING.base,
  },
  checkbox: {
    width: 20,
    height: 20,
    borderRadius: 4,
    borderWidth: 1.5,
    borderColor: COLORS.blue,
    backgroundColor: COLORS.white,
    justifyContent: 'center',
    alignItems: 'center',
  },
  checkboxChecked: {
    backgroundColor: COLORS.blue,
  },
  checkmark: {
    color: COLORS.white,
    fontSize: 13,
    fontWeight: '700',
  },
  checkLabel: {
    flex: 1,
    fontSize: 13.5,
    fontWeight: '500',
    color: COLORS.ink,
  },
  muted: {
    fontSize: 13.5,
    color: COLORS.inkMuted,
    marginBottom: SPACING.md,
  },
  statGrid: {
    flexDirection: 'row',
    gap: SPACING.sm,
    marginBottom: SPACING.base,
  },
  statMini: {
    flex: 1,
    backgroundColor: COLORS.bg,
    borderWidth: 1,
    borderColor: COLORS.borderSoft,
    borderRadius: RADII.md,
    paddingVertical: SPACING.md,
    paddingHorizontal: SPACING.sm,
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
    letterSpacing: 0.4,
    marginTop: 2,
  },
  patternList: {
    gap: SPACING.sm,
  },
  patternRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: SPACING.xs + 2,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.borderSoft,
  },
  patternName: {
    fontSize: 13.5,
    color: COLORS.ink,
    fontWeight: '500',
  },
  patternMeta: {
    fontSize: 13,
    color: COLORS.navy,
    fontWeight: '700',
  },
  examMetaFooter: {
    marginTop: SPACING.base,
    paddingTop: SPACING.md,
    borderTopWidth: 1,
    borderTopColor: COLORS.borderSoft,
    gap: 2,
  },
  examMetaTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: COLORS.navy,
  },
  examMetaSub: {
    fontSize: 12.5,
    color: COLORS.inkMuted,
  },
});
