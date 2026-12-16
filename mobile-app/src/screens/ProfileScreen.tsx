import React from 'react';
import { ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useAuth } from '../context/AuthContext';
import { useBranding } from '../context/BrandingContext';
import { GTSTHeader } from '../components/common/GTSTHeader';
import { GTSTFooter } from '../components/common/GTSTFooter';
import { GTSTCard } from '../components/ui/GTSTCard';
import { GTSTButton } from '../components/ui/GTSTButton';
import { COLORS, FONTS, RADII, SPACING } from '../theme/tokens';
import type { RootStackParamList } from '../types';

type NavProp = NativeStackNavigationProp<RootStackParamList, 'Profile'>;

export function ProfileScreen() {
  const navigation = useNavigation<NavProp>();
  const { student } = useAuth();
  const { examName } = useBranding();
  const { width } = useWindowDimensions();

  if (!student) return null;

  const isWide = width >= 800;
  const twoCol = width >= 540;

  const fields = [
    { label: 'Student Name', value: student.name, mono: false },
    { label: 'Registration ID', value: student.registrationId, mono: true },
    { label: 'Hall Ticket Number', value: student.hallTicketNumber, mono: true },
    { label: 'Class', value: student.class, mono: false },
    { label: 'Examination', value: examName, mono: false },
    { label: 'Exam Date', value: student.examDate, mono: false },
  ];

  return (
    <View style={styles.root}>
      <GTSTHeader />
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.wrap}>
          <View style={styles.head}>
            <Text style={styles.title}>Student Profile</Text>
            <Text style={styles.subtitle}>Your registration details.</Text>
          </View>

          <View style={[styles.grid, isWide && styles.gridWide]}>
            <GTSTCard style={[styles.card, isWide && styles.leftCard]}>
              <Text style={styles.cardHeading}>👤 Profile Details</Text>
              <View style={[styles.infoGrid, twoCol && styles.infoGridTwo]}>
                {fields.map((item) => (
                  <View
                    key={item.label}
                    style={[styles.infoItem, twoCol && styles.infoItemHalf]}
                  >
                    <Text style={styles.infoKey}>{item.label}</Text>
                    <Text style={[styles.infoVal, item.mono && styles.mono]}>
                      {item.value || '—'}
                    </Text>
                  </View>
                ))}
              </View>
            </GTSTCard>

            <GTSTCard style={[styles.card, isWide && styles.rightCard]}>
              <Text style={styles.cardHeading}>📄 Result</Text>
              <Text style={styles.resultNote}>
                Results are released on the official portal once the administrator publishes them.
              </Text>
              <GTSTButton
                title="View Result Status"
                onPress={() => navigation.navigate('Result')}
                block
              />
              {navigation.canGoBack() ? (
                <GTSTButton
                  title="Back"
                  variant="secondary"
                  onPress={() => navigation.goBack()}
                  block
                  style={styles.backBtn}
                />
              ) : null}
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
  wrap: {
    width: '100%',
    maxWidth: 1060,
    alignSelf: 'center',
    paddingHorizontal: SPACING.base,
    paddingVertical: SPACING.xl,
  },
  head: {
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
  grid: {
    gap: SPACING.base,
  },
  gridWide: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  card: {
    padding: SPACING.lg,
  },
  leftCard: {
    flex: 1.4,
  },
  rightCard: {
    flex: 1,
  },
  cardHeading: {
    fontSize: 16.5,
    fontWeight: '700',
    color: COLORS.navy,
    marginBottom: SPACING.md,
  },
  infoGrid: {
    gap: SPACING.sm,
  },
  infoGridTwo: {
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
    color: COLORS.inkMuted,
    marginBottom: 3,
  },
  infoVal: {
    fontSize: 14,
    fontWeight: '600',
    color: COLORS.navy,
  },
  mono: {
    fontFamily: FONTS.mono,
  },
  resultNote: {
    fontSize: 13,
    color: COLORS.inkMuted,
    lineHeight: 19,
    marginBottom: SPACING.base,
  },
  backBtn: {
    marginTop: SPACING.sm,
  },
});

