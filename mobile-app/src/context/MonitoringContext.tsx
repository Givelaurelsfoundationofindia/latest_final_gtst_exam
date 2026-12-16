import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import { AuthContext } from './AuthContext';
import { ExamContext } from './ExamContext';
import { createProctoringQueue } from '../utils/proctoringQueue';
import { recordProctoringEvent } from '../services/examService';
import { COLORS } from '../theme/tokens';

interface MonitoringContextValue {
  reportEvent: (eventType: string, eventMessage?: string) => Promise<any>;
  pendingCount: number;
}

export const MonitoringContext = createContext<MonitoringContextValue>({
  reportEvent: async () => null,
  pendingCount: 0,
});

export const MonitoringProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { token, student } = useContext(AuthContext);
  const { sessionId } = useContext(ExamContext);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const [pendingCount, setPendingCount] = useState(0);

  const queue = useMemo(
    () =>
      sessionId && student?.registrationId
        ? createProctoringQueue({
            key: `gtst_events_${student.registrationId}_${sessionId}`,
            storage: AsyncStorage,
            send: (event) => {
              if (!tokenRef.current) return Promise.reject(new Error('No auth token'));
              return recordProctoringEvent(tokenRef.current, { sessionId, ...event });
            },
          })
        : null,
    [sessionId, student?.registrationId]
  );

  useEffect(() => {
    let cancelled = false;
    const flush = async () => {
      if (!queue) return;
      const net = await NetInfo.fetch().catch(() => ({ isConnected: true }));
      if (net.isConnected === false) return;
      try {
        await queue.flush();
      } catch {
        // Keep unacknowledged events queued safely in AsyncStorage.
      }
      if (!cancelled) setPendingCount(queue.pending());
    };

    void flush();
    const timer = setInterval(() => void flush(), 5000);
    const unsubNet = NetInfo.addEventListener((state) => {
      if (state.isConnected) void flush();
    });

    return () => {
      cancelled = true;
      clearInterval(timer);
      unsubNet();
    };
  }, [queue]);

  const reportEvent = useCallback(
    async (eventType: string, eventMessage = '') => {
      if (!queue) return null;
      const { flush } = queue.enqueue(eventType, eventMessage);
      setPendingCount(queue.pending());
      try {
        return await flush;
      } finally {
        setPendingCount(queue.pending());
      }
    },
    [queue]
  );

  return (
    <MonitoringContext.Provider value={{ reportEvent, pendingCount }}>
      {children}
      {pendingCount > 0 ? (
        <View style={styles.banner} accessibilityLiveRegion="polite">
          <Text style={styles.bannerText}>
            {pendingCount} monitoring event{pendingCount === 1 ? '' : 's'} waiting to save. Keep the app open while reconnecting.
          </Text>
        </View>
      ) : null}
    </MonitoringContext.Provider>
  );
};

const styles = StyleSheet.create({
  banner: {
    position: 'absolute',
    bottom: 62,
    left: 14,
    right: 14,
    backgroundColor: COLORS.navy,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 9,
    zIndex: 500,
  },
  bannerText: {
    color: COLORS.white,
    fontSize: 12,
    fontWeight: '600',
    textAlign: 'center',
  },
});

export function useMonitoring() {
  return useContext(MonitoringContext);
}

