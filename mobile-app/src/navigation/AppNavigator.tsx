import React, { useEffect, useRef } from 'react';
import { NavigationContainer, useNavigationContainerRef } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { useAuth } from '../context/AuthContext';
import { useSystemCheck } from '../context/SystemCheckContext';
import { GTSTLoader } from '../components/ui/GTSTLoader';
import { LandingScreen } from '../screens/LandingScreen';
import { StudentConfirmScreen } from '../screens/StudentConfirmScreen';
import { StudentDashboardScreen } from '../screens/StudentDashboardScreen';
import { SystemCheckScreen } from '../screens/SystemCheckScreen';
import { ExamProctoringRulesScreen } from '../screens/ExamProctoringRulesScreen';
import { ExamScreen } from '../screens/ExamScreen';
import { SummaryScreen } from '../screens/SummaryScreen';
import { SuccessScreen } from '../screens/SuccessScreen';
import { ProfileScreen } from '../screens/ProfileScreen';
import { ResultScreen } from '../screens/ResultScreen';
import type { RootStackParamList } from '../types';

const Stack = createNativeStackNavigator<RootStackParamList>();

const EXAM_FLOW_ROUTES = new Set<keyof RootStackParamList>([
  'SystemCheck',
  'ExamProctoringRules',
  'Exam',
  'Summary',
]);

function GuardedExamProctoringRules({ navigation }: any) {
  const { systemCheckComplete, systemCheckCompleteRef } = useSystemCheck();
  const hasSystemCheck = systemCheckComplete || systemCheckCompleteRef.current;
  useEffect(() => {
    if (!hasSystemCheck) {
      navigation.reset({ index: 0, routes: [{ name: 'SystemCheck' }] });
    }
  }, [hasSystemCheck, navigation]);

  if (!hasSystemCheck) {
    return <GTSTLoader message="Verifying system check status…" />;
  }
  return <ExamProctoringRulesScreen />;
}

function GuardedExamScreen({ navigation }: any) {
  const {
    systemCheckComplete,
    proctoringAcknowledged,
    systemCheckCompleteRef,
    proctoringAcknowledgedRef,
  } = useSystemCheck();
  const hasSystemCheck = systemCheckComplete || systemCheckCompleteRef.current;
  const hasProctoringAck = proctoringAcknowledged || proctoringAcknowledgedRef.current;
  useEffect(() => {
    if (!hasSystemCheck) {
      navigation.reset({ index: 0, routes: [{ name: 'SystemCheck' }] });
    } else if (!hasProctoringAck) {
      navigation.reset({ index: 0, routes: [{ name: 'ExamProctoringRules' }] });
    }
  }, [hasSystemCheck, hasProctoringAck, navigation]);

  if (!hasSystemCheck || !hasProctoringAck) {
    return <GTSTLoader message="Preparing examination…" />;
  }
  return <ExamScreen />;
}

export function AppNavigator({
  currentRouteName,
  onRouteChange,
}: {
  currentRouteName: keyof RootStackParamList | '';
  onRouteChange: (route: keyof RootStackParamList | '') => void;
}) {
  const navigationRef = useNavigationContainerRef<RootStackParamList>();
  const { isAuthenticated, student, authLoading } = useAuth();
  const { gatesHydrated, setExamFlowActive } = useSystemCheck();
  const keepAwakeActiveRef = useRef(false);

  useEffect(() => {
    const inFlow = Boolean(
      currentRouteName &&
        EXAM_FLOW_ROUTES.has(currentRouteName as keyof RootStackParamList)
    );
    setExamFlowActive(inFlow);

    if (inFlow && !keepAwakeActiveRef.current) {
      keepAwakeActiveRef.current = true;
      void activateKeepAwakeAsync('gtst-exam').catch(() => {});
    } else if (!inFlow && keepAwakeActiveRef.current) {
      keepAwakeActiveRef.current = false;
      void deactivateKeepAwake('gtst-exam').catch(() => {});
    }
  }, [currentRouteName, setExamFlowActive]);

  useEffect(() => {
    return () => {
      if (keepAwakeActiveRef.current) {
        void deactivateKeepAwake('gtst-exam').catch(() => {});
      }
    };
  }, []);

  if (authLoading || !gatesHydrated) {
    return <GTSTLoader message="Restoring your session…" />;
  }

  const syncCurrentRoute = () => {
    const route = navigationRef.getCurrentRoute();
    onRouteChange((route?.name as keyof RootStackParamList) || '');
  };

  if (!isAuthenticated || !student) {
    return (
      <NavigationContainer
        key="guest"
        ref={navigationRef}
        onReady={syncCurrentRoute}
        onStateChange={syncCurrentRoute}
      >
        <Stack.Navigator
          initialRouteName="Landing"
          screenOptions={{ headerShown: false, animation: 'fade' }}
        >
          <Stack.Screen name="Landing" component={LandingScreen} />
        </Stack.Navigator>
      </NavigationContainer>
    );
  }

  return (
    <NavigationContainer
      key="auth"
      ref={navigationRef}
      onReady={syncCurrentRoute}
      onStateChange={syncCurrentRoute}
    >
      <Stack.Navigator
        initialRouteName="StudentConfirm"
        screenOptions={{
          headerShown: false,
          gestureEnabled: false,
          animation: 'fade',
        }}
      >
        <Stack.Screen name="StudentConfirm" component={StudentConfirmScreen} />
        <Stack.Screen name="StudentDashboard" component={StudentDashboardScreen} />
        <Stack.Screen name="SystemCheck" component={SystemCheckScreen} />
        <Stack.Screen
          name="ExamProctoringRules"
          component={GuardedExamProctoringRules}
        />
        <Stack.Screen name="Exam" component={GuardedExamScreen} />
        <Stack.Screen name="Summary" component={SummaryScreen} />
        <Stack.Screen name="Success" component={SuccessScreen} />
        <Stack.Screen
          name="Profile"
          component={ProfileScreen}
          options={{ gestureEnabled: true }}
        />
        <Stack.Screen
          name="Result"
          component={ResultScreen}
          options={{ gestureEnabled: true }}
        />
      </Stack.Navigator>
    </NavigationContainer>
  );
}
