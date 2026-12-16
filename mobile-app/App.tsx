import React, { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { BrandingProvider } from './src/context/BrandingContext';
import { AuthProvider } from './src/context/AuthContext';
import { SystemCheckProvider } from './src/context/SystemCheckContext';
import { ExamProvider } from './src/context/ExamContext';
import { MonitoringProvider } from './src/context/MonitoringContext';
import { LiveInvigilationProvider } from './src/context/LiveInvigilationContext';
import { AppNavigator } from './src/navigation/AppNavigator';
import { ExamSafety } from './src/components/common/ExamSafety';
import { GTSTCard } from './src/components/ui/GTSTCard';
import { GTSTButton } from './src/components/ui/GTSTButton';
import { COLORS, SPACING } from './src/theme/tokens';
import type { RootStackParamList } from './src/types';

interface BoundaryState {
  hasError: boolean;
  errorMessage: string;
}

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  BoundaryState
> {
  state: BoundaryState = { hasError: false, errorMessage: '' };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return {
      hasError: true,
      errorMessage:
        error?.message || 'An unexpected error occurred in the application.',
    };
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <View style={styles.errorContainer}>
        <GTSTCard style={styles.errorCard}>
          <Text style={styles.errorTitle}>Something went wrong</Text>
          <Text style={styles.errorText}>{this.state.errorMessage}</Text>
          <GTSTButton
            title="Reload Screen"
            onPress={() => this.setState({ hasError: false, errorMessage: '' })}
            block
          />
        </GTSTCard>
      </View>
    );
  }
}

export default function App() {
  const [currentRouteName, setCurrentRouteName] = useState<
    keyof RootStackParamList | ''
  >('');

  return (
    <SafeAreaProvider style={styles.root}>
      <AppErrorBoundary>
        <BrandingProvider>
          <AuthProvider>
            <SystemCheckProvider>
              <ExamProvider>
                <MonitoringProvider>
                  <LiveInvigilationProvider currentRouteName={currentRouteName}>
                    <StatusBar style="light" backgroundColor={COLORS.navy} />
                    <AppNavigator
                      currentRouteName={currentRouteName}
                      onRouteChange={setCurrentRouteName}
                    />
                    <ExamSafety currentRouteName={currentRouteName} />
                  </LiveInvigilationProvider>
                </MonitoringProvider>
              </ExamProvider>
            </SystemCheckProvider>
          </AuthProvider>
        </BrandingProvider>
      </AppErrorBoundary>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: COLORS.bg,
  },
  errorContainer: {
    flex: 1,
    backgroundColor: COLORS.bg,
    justifyContent: 'center',
    alignItems: 'center',
    padding: SPACING.base,
  },
  errorCard: {
    width: '100%',
    maxWidth: 440,
    padding: SPACING.xl,
    gap: SPACING.md,
  },
  errorTitle: {
    fontSize: 19,
    fontWeight: '700',
    color: COLORS.danger,
  },
  errorText: {
    fontSize: 14,
    color: COLORS.inkMuted,
    lineHeight: 20,
  },
});

