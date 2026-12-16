import React, { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useAuth } from '../context/AuthContext';
import { useExam } from '../context/ExamContext';
import { usePreventBackNavigation } from '../hooks/usePreventBackNavigation';
import { GTSTHeader } from '../components/common/GTSTHeader';
import { GTSTFooter } from '../components/common/GTSTFooter';
import { GTSTCard } from '../components/ui/GTSTCard';
import { GTSTButton } from '../components/ui/GTSTButton';
import { GTSTModal } from '../components/ui/GTSTModal';
import { COLORS, RADII, SPACING } from '../theme/tokens';
import type { RootStackParamList } from '../types';

type NavProp = NativeStackNavigationProp<RootStackParamList, 'Summary'>;

export function SummaryScreen() {
  const navigation = useNavigation<NavProp>();
  usePreventBackNavigation();

  const { student } = useAuth();
  const {
    subjectsMeta,
    answeredCountFor,
    showSubmitConfirm,
    setShowSubmitConfirm,
    finalizeSubmission,
    examInitError,
    initExam,
    submitted,
  } = useExam();

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (submitted) {
      navigation.reset({ index: 0, routes: [{ name: 'Success' }] });
    }
  }, [submitted, navigation]);

  useEffect(() => {
    if (!student) return;
    if (submitted) {
      navigation.reset({ index: 0, routes: [{ name: 'Success' }] });
      return;
    }
    void initExam().then((res) => {
      if (res.success && res.submitted) {
        navigation.reset({ index: 0, routes: [{ name: 'Success' }] });
      } else if (res.success && !res.examComplete) {
        navigation.reset({ index: 0, routes: [{ name: 'Exam' }] });
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [student]);

  if (!student) return null;

  if (!subjectsMeta.length) {
    const autoSubmitted = examInitError?.data?.status === 'SUBMITTED';
    return (
      <View style={styles.root}>
        <GTSTHeader />
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <View style={styles.centerWrap}>
            <GTSTCard style={styles.centerCard}>
              <Text style={styles.centerMsg}>
                {examInitError ? examInitError.message : 'Loading your examination summary…'}
              </Text>
              {examInitError ? (
                <GTSTButton
                  title={autoSubmitted ? 'Continue' : 'Retry'}
                  onPress={() => {
                    if (autoSubmitted) {
                      navigation.reset({ index: 0, routes: [{ name: 'Success' }] });
                    } else {
                      void initExam();
                    }
                  }}
                  style={styles.centerBtn}
                />
              ) : null}
            </GTSTCard>
          </View>
          <GTSTFooter />
        </ScrollView>
      </View>
    );
  }

  const rows = subjectsMeta
    .filter((subject) => subject.questionCount > 0)
    .map((subject) => {
      const total = subject.questionCount;
      const done = Math.min(answeredCountFor(subject.subjectKey), total);
      const pct = total > 0 ? Math.round((done / total) * 100) : 0;
      return { subject, done, total, unattempted: total - done, pct };
    });

  const totalDone = rows.reduce((a, r) => a + r.done, 0);
  const totalQ = rows.reduce((a, r) => a + r.total, 0);
  const totalUnattempted = totalQ - totalDone;

  const handleConfirmSubmit = async () => {
    if (submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await finalizeSubmission();
      setShowSubmitConfirm(false);
      navigation.reset({ index: 0, routes: [{ name: 'Success' }] });
    } catch (error: any) {
      if (error?.data?.submittedAt) {
        setShowSubmitConfirm(false);
        navigation.reset({ index: 0, routes: [{ name: 'Success' }] });
        return;
      }
      setSubmitError(
        error instanceof Error
          ? error.message
          : 'Unable to submit your examination. Please check your connection and try again.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <View style={styles.root}>
      <GTSTHeader />
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.wrap}>
          <View style={styles.head}>
            <Text style={styles.title}>Examination Summary</Text>
            <Text style={styles.subtitle}>
              Your question sequence is complete. Submit your saved attempt.
            </Text>
          </View>

          <GTSTCard style={styles.tableCard}>
            <View style={styles.tableHeader}>
              <Text style={[styles.th, styles.colSubj]}>Section</Text>
              <Text style={[styles.th, styles.colNum]}>Attempted</Text>
              <Text style={[styles.th, styles.colNum]}>Unattempted</Text>
              <Text style={[styles.th, styles.colProg]}>Progress</Text>
            </View>
            {rows.map((r) => (
              <View key={r.subject.subjectId} style={styles.tableRow}>
                <Text style={[styles.tdSubj, styles.colSubj]}>{r.subject.subjectName}</Text>
                <Text style={[styles.td, styles.colNum]}>
                  {r.done} / {r.total}
                </Text>
                <Text style={[styles.td, styles.colNum]}>{r.unattempted}</Text>
                <View style={styles.colProg}>
                  <View style={styles.progressMini}>
                    <View
                      style={[
                        styles.progressMiniFill,
                        {
                          width: `${r.pct}%`,
                          backgroundColor: r.pct === 100 ? COLORS.success : COLORS.warning,
                        },
                      ]}
                    />
                  </View>
                </View>
              </View>
            ))}
          </GTSTCard>

          <View style={styles.totalRow}>
            <Text style={styles.totalLabel}>Total Attempted</Text>
            <Text style={styles.totalValue}>
              {totalDone} / {totalQ}
            </Text>
          </View>

          <View style={styles.totalRow}>
            <Text style={styles.totalLabel}>Total Unattempted</Text>
            <Text style={styles.totalValue}>
              {totalUnattempted} / {totalQ}
            </Text>
          </View>

          <GTSTCard style={styles.submitCard}>
            <Text style={styles.submitNote}>
              Once submitted, you will not be able to make any further changes to your answers. Your saved answers will be submitted securely.
            </Text>
            <GTSTButton
              title="Submit Examination"
              onPress={() => setShowSubmitConfirm(true)}
              size="lg"
              block
            />
          </GTSTCard>
        </View>
        <GTSTFooter />
      </ScrollView>

      <GTSTModal visible={showSubmitConfirm} maxWidth={440}>
        <Text style={styles.modalTitle}>Confirm Submission</Text>
        <Text style={styles.modalDesc}>
          Are you sure you want to submit your examination? You will not be able to make changes after submission.
        </Text>
        {submitError ? <Text style={styles.modalErr}>{submitError}</Text> : null}
        <View style={styles.modalActions}>
          <GTSTButton
            title="Cancel"
            variant="secondary"
            disabled={submitting}
            onPress={() => setShowSubmitConfirm(false)}
            style={styles.modalBtn}
          />
          <GTSTButton
            title={submitting ? 'Submitting…' : 'Confirm Submission'}
            disabled={submitting}
            loading={submitting}
            onPress={() => {
              void handleConfirmSubmit();
            }}
            style={styles.modalBtn}
          />
        </View>
      </GTSTModal>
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
    maxWidth: 760,
    alignSelf: 'center',
    paddingHorizontal: SPACING.base,
    paddingVertical: SPACING.xl,
    gap: SPACING.md,
  },
  centerWrap: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: SPACING.base,
  },
  centerCard: {
    width: '100%',
    maxWidth: 460,
    padding: SPACING.xl,
    alignItems: 'center',
  },
  centerMsg: {
    fontSize: 15,
    color: COLORS.ink,
    textAlign: 'center',
  },
  centerBtn: {
    marginTop: SPACING.base,
  },
  head: {
    alignItems: 'center',
    marginBottom: SPACING.sm,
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
  tableCard: {
    paddingHorizontal: SPACING.base,
    paddingVertical: SPACING.sm,
  },
  tableHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: SPACING.sm,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.border,
  },
  tableRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: SPACING.md,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.borderSoft,
  },
  th: {
    fontSize: 11.5,
    fontWeight: '700',
    color: COLORS.inkMuted,
    textTransform: 'uppercase',
  },
  tdSubj: {
    fontSize: 14,
    fontWeight: '700',
    color: COLORS.navy,
  },
  td: {
    fontSize: 13.5,
    color: COLORS.ink,
    fontWeight: '600',
  },
  colSubj: {
    flex: 1.5,
  },
  colNum: {
    flex: 0.9,
    textAlign: 'center',
  },
  colProg: {
    flex: 1,
    paddingLeft: SPACING.sm,
  },
  progressMini: {
    height: 8,
    borderRadius: RADII.pill,
    backgroundColor: COLORS.borderSoft,
    overflow: 'hidden',
  },
  progressMiniFill: {
    height: '100%',
    borderRadius: RADII.pill,
  },
  totalRow: {
    backgroundColor: COLORS.white,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADII.md,
    paddingHorizontal: SPACING.base,
    paddingVertical: SPACING.md,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  totalLabel: {
    fontSize: 14,
    fontWeight: '600',
    color: COLORS.inkMuted,
  },
  totalValue: {
    fontSize: 16,
    fontWeight: '700',
    color: COLORS.navy,
  },
  submitCard: {
    padding: SPACING.base,
    gap: SPACING.md,
  },
  submitNote: {
    fontSize: 13,
    color: COLORS.inkMuted,
    lineHeight: 19,
  },
  modalTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: COLORS.navy,
    marginBottom: SPACING.xs,
  },
  modalDesc: {
    fontSize: 14,
    color: COLORS.inkMuted,
    lineHeight: 20,
    marginBottom: SPACING.md,
  },
  modalErr: {
    fontSize: 13,
    color: COLORS.danger,
    marginBottom: SPACING.md,
  },
  modalActions: {
    flexDirection: 'row',
    gap: SPACING.sm,
  },
  modalBtn: {
    flex: 1,
  },
});
