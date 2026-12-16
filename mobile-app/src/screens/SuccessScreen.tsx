import React, { useEffect, useState } from 'react';
import { Linking, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useAuth } from '../context/AuthContext';
import { useExam } from '../context/ExamContext';
import { useBranding } from '../context/BrandingContext';
import { usePreventBackNavigation } from '../hooks/usePreventBackNavigation';
import { fetchMyResult } from '../services/examService';
import { OFFICIAL_SITE_URL } from '../utils/constants';
import { GTSTHeader } from '../components/common/GTSTHeader';
import { GTSTFooter } from '../components/common/GTSTFooter';
import { GTSTCard } from '../components/ui/GTSTCard';
import { GTSTButton } from '../components/ui/GTSTButton';
import { COLORS, FONTS, RADII, SPACING } from '../theme/tokens';
import type { RootStackParamList } from '../types';

type NavProp = NativeStackNavigationProp<RootStackParamList, 'Success'>;

export function SuccessScreen() {
  const navigation = useNavigation<NavProp>();
  usePreventBackNavigation();

  const { student, token } = useAuth();
  const { submitTime, totalAnsweredCount, subjectsMeta } = useExam();
  const { examName } = useBranding();

  const [completion, setCompletion] = useState<{
    examName?: string;
    submittedAt?: string;
    totalQuestions?: number;
    attemptedQuestions?: number;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    if (!token) return undefined;
    let cancelled = false;
    setError(null);

    fetchMyResult(token)
      .then((data) => {
        if (cancelled) return;
        if (!data.submitted) {
          navigation.reset({ index: 0, routes: [{ name: 'StudentDashboard' }] });
          return;
        }
        setCompletion(data.completion || data.result || {});
      })
      .catch((failure) => {
        if (!cancelled) {
          setError(
            failure instanceof Error
              ? failure.message
              : 'Unable to confirm your submission.'
          );
        }
      });

    return () => {
      cancelled = true;
    };
  }, [token, navigation, retryCount]);

  if (!student) return null;

  const submittedAt = completion?.submittedAt || submitTime;
  const formattedTime = submittedAt
    ? new Date(submittedAt).toLocaleTimeString('en-IN', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Asia/Kolkata',
      })
    : 'Recorded by the examination server';

  const total =
    completion?.totalQuestions ??
    subjectsMeta.reduce((sum, subject) => sum + subject.questionCount, 0);
  const attempted = completion?.attemptedQuestions ?? totalAnsweredCount();

  return (
    <View style={styles.root}>
      <GTSTHeader onProfilePress={() => navigation.navigate('Profile')} />
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.wrap}>
          <GTSTCard style={styles.successCard}>
            {completion ? (
              <>
                <View style={styles.tickCircle}>
                  <Text style={styles.tickText}>✓</Text>
                </View>
                <Text style={styles.title}>Exam Completed Successfully</Text>
                <Text style={styles.subtitle}>
                  Your examination has been submitted securely.
                </Text>

                <View style={styles.infoList}>
                  <View style={styles.infoRow}>
                    <Text style={styles.infoKey}>Student Name</Text>
                    <Text style={styles.infoVal}>{student.name}</Text>
                  </View>
                  <View style={styles.infoRow}>
                    <Text style={styles.infoKey}>Registration Number</Text>
                    <Text style={[styles.infoVal, styles.mono]}>{student.registrationId}</Text>
                  </View>
                  <View style={styles.infoRow}>
                    <Text style={styles.infoKey}>Exam Name</Text>
                    <Text style={styles.infoVal}>{completion.examName || examName}</Text>
                  </View>
                  <View style={styles.infoRow}>
                    <Text style={styles.infoKey}>Submission Time (IST)</Text>
                    <Text style={styles.infoVal}>{formattedTime}</Text>
                  </View>
                  {total > 0 ? (
                    <View style={[styles.infoRow, styles.infoRowLast]}>
                      <Text style={styles.infoKey}>Questions Attempted</Text>
                      <Text style={styles.infoVal}>
                        {attempted} / {total}
                      </Text>
                    </View>
                  ) : null}
                </View>

                <Text style={styles.thankYou}>
                  Thank you for participating in the examination.
                </Text>

                <View style={styles.actions}>
                  <GTSTButton
                    title="View Result Status"
                    onPress={() => navigation.navigate('Result')}
                    block
                  />
                  <GTSTButton
                    title="Open Official Portal"
                    variant="secondary"
                    onPress={() => {
                      void Linking.openURL(OFFICIAL_SITE_URL);
                    }}
                    block
                  />
                </View>
              </>
            ) : (
              <>
                <Text style={styles.title}>Confirming Examination Submission</Text>
                <Text style={[styles.subtitle, error ? styles.errText : null]}>
                  {error || 'Checking your attempt with the examination server…'}
                </Text>
                {error ? (
                  <GTSTButton
                    title="Retry verification"
                    onPress={() => setRetryCount((v) => v + 1)}
                    style={styles.retryBtn}
                  />
                ) : null}
              </>
            )}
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
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: SPACING.base,
    paddingVertical: SPACING.xl,
  },
  successCard: {
    width: '100%',
    maxWidth: 540,
    padding: SPACING.xl,
    alignItems: 'center',
  },
  tickCircle: {
    width: 64,
    height: 64,
    borderRadius: RADII.pill,
    backgroundColor: COLORS.successTint,
    borderWidth: 2,
    borderColor: COLORS.successBorder,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: SPACING.base,
  },
  tickText: {
    fontSize: 30,
    fontWeight: '800',
    color: COLORS.success,
  },
  title: {
    fontSize: 22,
    fontWeight: '700',
    color: COLORS.navy,
    textAlign: 'center',
    marginBottom: 6,
  },
  subtitle: {
    fontSize: 14,
    color: COLORS.inkMuted,
    textAlign: 'center',
    marginBottom: SPACING.lg,
  },
  errText: {
    color: COLORS.danger,
  },
  infoList: {
    width: '100%',
    backgroundColor: COLORS.bg,
    borderWidth: 1,
    borderColor: COLORS.borderSoft,
    borderRadius: RADII.md,
    paddingHorizontal: SPACING.base,
    marginBottom: SPACING.lg,
  },
  infoRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: SPACING.sm + 3,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.borderSoft,
    gap: SPACING.md,
  },
  infoRowLast: {
    borderBottomWidth: 0,
  },
  infoKey: {
    fontSize: 13,
    color: COLORS.inkMuted,
  },
  infoVal: {
    fontSize: 13.5,
    fontWeight: '700',
    color: COLORS.navy,
    flexShrink: 1,
    textAlign: 'right',
  },
  mono: {
    fontFamily: FONTS.mono,
  },
  thankYou: {
    fontSize: 13.5,
    color: COLORS.inkMuted,
    textAlign: 'center',
    marginBottom: SPACING.lg,
  },
  actions: {
    width: '100%',
    gap: SPACING.sm,
  },
  retryBtn: {
    marginTop: SPACING.sm,
  },
});
