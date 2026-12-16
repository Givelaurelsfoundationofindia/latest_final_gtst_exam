import React from 'react';
import { ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useAuth } from '../context/AuthContext';
import { useSystemCheck } from '../context/SystemCheckContext';
import { usePreventBackNavigation } from '../hooks/usePreventBackNavigation';
import { GTSTHeader } from '../components/common/GTSTHeader';
import { GTSTFooter } from '../components/common/GTSTFooter';
import { GTSTCard } from '../components/ui/GTSTCard';
import { GTSTButton } from '../components/ui/GTSTButton';
import { GTSTAlert } from '../components/ui/GTSTAlert';
import { COLORS, FONTS, RADII, SPACING } from '../theme/tokens';
import type { RootStackParamList } from '../types';

type NavProp = NativeStackNavigationProp<RootStackParamList, 'StudentConfirm'>;

export function StudentConfirmScreen() {
  const navigation = useNavigation<NavProp>();
  const { student } = useAuth();
  const { resetSystemCheck } = useSystemCheck();
  const { width } = useWindowDimensions();
  usePreventBackNavigation();

  if (!student) {
    return null;
  }

  const twoColumns = width >= 600;
  const firstName = student.name.split(' ')[0] || student.name;

  const handleContinue = () => {
    resetSystemCheck();
    navigation.reset({ index: 0, routes: [{ name: 'StudentDashboard' }] });
  };

  const fields = [
    { label: 'Student Name', value: student.name, mono: false },
    { label: 'Registration ID', value: student.registrationId, mono: true },
    { label: 'Hall Ticket Number', value: student.hallTicketNumber, mono: true },
    { label: 'Class', value: student.class, mono: false },
    { label: 'Exam Date', value: student.examDate, mono: false },
  ];

  return (
    <View style={styles.root}>
      <GTSTHeader />
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.pageWrap}>
          <View style={styles.pageHead}>
            <Text style={styles.heading}>Welcome, {firstName}</Text>
            <Text style={styles.subheading}>
              Please verify your details before proceeding to the examination.
            </Text>
          </View>

          <GTSTCard style={styles.confirmCard}>
            <View style={[styles.grid, twoColumns && styles.gridTwoCol]}>
              {fields.map((item) => (
                <View
                  key={item.label}
                  style={[styles.infoItem, twoColumns && styles.infoItemHalf]}
                >
                  <Text style={styles.infoKey}>{item.label}</Text>
                  <Text style={[styles.infoValue, item.mono && styles.mono]}>
                    {item.value || '—'}
                  </Text>
                </View>
              ))}
            </View>

            <GTSTAlert
              tone="info"
              message="✔️ Please verify your details. Contact your exam coordinator immediately if anything is incorrect."
              style={styles.notice}
            />

            <GTSTButton
              title="Continue to Dashboard →"
              onPress={handleContinue}
              size="lg"
              block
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
  pageWrap: {
    width: '100%',
    maxWidth: 720,
    alignSelf: 'center',
    paddingHorizontal: SPACING.base,
    paddingVertical: SPACING.xl,
  },
  pageHead: {
    alignItems: 'center',
    marginBottom: SPACING.lg,
  },
  heading: {
    fontSize: 24,
    fontWeight: '700',
    color: COLORS.navy,
    textAlign: 'center',
    marginBottom: 4,
  },
  subheading: {
    fontSize: 14,
    color: COLORS.inkMuted,
    textAlign: 'center',
  },
  confirmCard: {
    padding: SPACING.lg,
  },
  grid: {
    gap: SPACING.sm,
    marginBottom: SPACING.base,
  },
  gridTwoCol: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  infoItem: {
    backgroundColor: COLORS.bg,
    borderWidth: 1,
    borderColor: COLORS.borderSoft,
    borderRadius: RADII.md,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm + 2,
  },
  infoItemHalf: {
    width: '48.5%',
  },
  infoKey: {
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
    color: COLORS.inkMuted,
    marginBottom: 3,
  },
  infoValue: {
    fontSize: 14.5,
    fontWeight: '600',
    color: COLORS.navy,
  },
  mono: {
    fontFamily: FONTS.mono,
  },
  notice: {
    marginBottom: SPACING.base,
  },
});
