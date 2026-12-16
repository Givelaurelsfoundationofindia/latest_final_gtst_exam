import React, { useState } from 'react';
import {
  Image,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useAuth } from '../context/AuthContext';
import { useBranding } from '../context/BrandingContext';
import { GTSTHeader } from '../components/common/GTSTHeader';
import { GTSTFooter } from '../components/common/GTSTFooter';
import { GTSTCard } from '../components/ui/GTSTCard';
import { GTSTInput } from '../components/ui/GTSTInput';
import { GTSTButton } from '../components/ui/GTSTButton';
import { GTSTAlert } from '../components/ui/GTSTAlert';
import { COLORS, RADII, SPACING } from '../theme/tokens';

function formatDobInput(raw: string): string {
  // Auto-dash for DD-MM-YYYY format (e.g. 14052010 -> 14-05-2010)
  const digits = raw.replace(/\D/g, '').slice(0, 8);
  if (digits.length <= 2) return digits;
  if (digits.length <= 4) return `${digits.slice(0, 2)}-${digits.slice(2)}`;
  return `${digits.slice(0, 2)}-${digits.slice(2, 4)}-${digits.slice(4, 8)}`;
}

export function LandingScreen() {
  const { login, loading, sessionError, clearSessionError } = useAuth();
  const { examName, logoSource } = useBranding();

  const [aadhaarNumber, setAadhaarNumber] = useState('');
  const [dateOfBirth, setDateOfBirth] = useState('');
  const [error, setError] = useState('');

  const handleSubmit = async () => {
    setError('');
    clearSessionError();
    if (!/^\d{12}$/.test(aadhaarNumber)) {
      setError('Please enter a valid 12-digit Aadhaar number.');
      return;
    }
    const trimmedDob = dateOfBirth.trim();
    if (!/^\d{2}-\d{2}-\d{4}$/.test(trimmedDob)) {
      setError('Please enter your Date of Birth in DD-MM-YYYY format.');
      return;
    }

    const [d, m, y] = trimmedDob.split('-');
    const isoDob = `${y}-${m}-${d}`;
    const result = await login({ aadhaarNumber, dateOfBirth: isoDob });
    if (!result.success) {
      setError(result.message || 'Login failed. Please check your Aadhaar number and Date of Birth.');
    }
  };

  const displayError = error || sessionError;

  return (
    <View style={styles.root}>
      <GTSTHeader />
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.cardWrap}>
            <GTSTCard style={styles.loginCard}>
              <View style={styles.loginHead}>
                <View style={styles.logoBox}>
                  <Image
                    source={logoSource}
                    accessibilityLabel={`${examName} logo`}
                    style={styles.logo}
                    resizeMode="contain"
                  />
                </View>
                <Text style={styles.title}>Student Login</Text>
                <Text style={styles.subtitle}>
                  Enter your Aadhaar number and Date of Birth to begin
                </Text>
              </View>

              <GTSTInput
                label="Aadhaar Number"
                placeholder="Enter 12-digit Aadhaar number"
                value={aadhaarNumber}
                onChangeText={(text) => {
                  setError('');
                  setAadhaarNumber(text.replace(/\D/g, '').slice(0, 12));
                }}
                keyboardType="number-pad"
                secureTextEntry
                maxLength={12}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="next"
              />

              <GTSTInput
                label="Date of Birth"
                placeholder="DD-MM-YYYY"
                hint="Format: DD-MM-YYYY (e.g. 14-05-2010)"
                value={dateOfBirth}
                onChangeText={(text) => {
                  setError('');
                  setDateOfBirth(formatDobInput(text));
                }}
                keyboardType={Platform.OS === 'ios' ? 'numbers-and-punctuation' : 'number-pad'}
                maxLength={10}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="done"
                onSubmitEditing={() => {
                  void handleSubmit();
                }}
              />

              {displayError ? (
                <GTSTAlert
                  message={`⚠ ${displayError}`}
                  tone="danger"
                  style={styles.alert}
                />
              ) : null}

              <GTSTButton
                title={loading ? 'Verifying...' : 'Login'}
                onPress={() => {
                  void handleSubmit();
                }}
                loading={loading}
                disabled={loading}
                size="lg"
                block
                style={styles.loginBtn}
              />
            </GTSTCard>
          </View>
          <GTSTFooter />
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: COLORS.bg,
  },
  flex: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'space-between',
  },
  cardWrap: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: SPACING.base,
    paddingVertical: SPACING.xl,
  },
  loginCard: {
    width: '100%',
    maxWidth: 460,
    padding: SPACING.xl,
  },
  loginHead: {
    alignItems: 'center',
    marginBottom: SPACING.lg,
  },
  logoBox: {
    width: 72,
    height: 72,
    borderRadius: RADII.base,
    backgroundColor: COLORS.white,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: SPACING.md,
  },
  logo: {
    width: 68,
    height: 68,
  },
  title: {
    fontSize: 22,
    fontWeight: '700',
    color: COLORS.navy,
    marginBottom: 4,
    textAlign: 'center',
  },
  subtitle: {
    fontSize: 13.5,
    color: COLORS.inkMuted,
    textAlign: 'center',
  },
  alert: {
    marginBottom: SPACING.md,
  },
  loginBtn: {
    marginTop: SPACING.xs,
  },
});
