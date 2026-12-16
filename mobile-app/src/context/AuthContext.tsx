import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { loginStudent, logoutStudent, sendAuthHeartbeat } from '../services/examService';
import {
  clearStudentSession,
  loadStudentSession,
  saveStudentSession,
  saveStudentTokenOnly,
} from '../store/storage';
import type { Student } from '../types';

function decodeJwtPayload(token: string): Record<string, any> | null {
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const jsonStr =
      typeof globalThis.atob === 'function'
        ? globalThis.atob(padded)
        : Buffer.from(padded, 'base64').toString('utf8');
    return JSON.parse(jsonStr);
  } catch {
    return null;
  }
}

function isTokenExpired(token: string): boolean {
  const payload = decodeJwtPayload(token);
  return !payload || typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now();
}

interface AuthContextValue {
  student: Student | null;
  token: string | null;
  isAuthenticated: boolean;
  loading: boolean;
  authLoading: boolean;
  sessionError: string;
  login: (credentials: { aadhaarNumber: string; dateOfBirth: string }) => Promise<{
    success: boolean;
    data?: Student;
    message?: string;
  }>;
  logout: () => Promise<void>;
  clearSessionError: () => void;
}

export const AuthContext = createContext<AuthContextValue>({
  student: null,
  token: null,
  isAuthenticated: false,
  loading: false,
  authLoading: true,
  sessionError: '',
  login: async () => ({ success: false }),
  logout: async () => {},
  clearSessionError: () => {},
});

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [student, setStudent] = useState<Student | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [authLoading, setAuthLoading] = useState(true);
  const [sessionError, setSessionError] = useState('');

  const recoveryToken = useRef<string | null>(null);
  const currentToken = useRef<string | null>(null);
  const identityVersion = useRef(0);
  currentToken.current = token;

  useEffect(() => {
    let cancelled = false;
    const timeoutId = setTimeout(() => {
      if (!cancelled) setAuthLoading(false);
    }, 3000);
    (async () => {
      try {
        const saved = await loadStudentSession();
        if (cancelled) return;
        if (saved?.student && saved?.token) {
          recoveryToken.current = saved.token;
          if (!isTokenExpired(saved.token)) {
            setStudent(saved.student);
            setToken(saved.token);
            setIsAuthenticated(true);
          }
        }
      } finally {
        clearTimeout(timeoutId);
        if (!cancelled) setAuthLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(timeoutId);
    };
  }, []);

  useEffect(() => {
    if (!student || !token) return undefined;
    let cancelled = false;
    let busy = false;
    const version = identityVersion.current;

    const heartbeat = async () => {
      if (busy || !currentToken.current) return;
      const net = await NetInfo.fetch().catch(() => ({ isConnected: true }));
      if (net.isConnected === false) return;
      busy = true;
      try {
        const response = await sendAuthHeartbeat(currentToken.current);
        if (cancelled || identityVersion.current !== version) return;
        if (response?.token) {
          recoveryToken.current = response.token;
          currentToken.current = response.token;
          setToken(response.token);
          await saveStudentTokenOnly(response.token);
        }
      } catch (error: any) {
        if (!cancelled && identityVersion.current === version && [401, 409].includes(error?.status)) {
          recoveryToken.current = currentToken.current;
          setSessionError(error.message || 'Your session has expired. Please log in again to resume.');
          setStudent(null);
          setToken(null);
          setIsAuthenticated(false);
        }
      } finally {
        busy = false;
      }
    };

    void heartbeat();
    const timer = setInterval(() => void heartbeat(), 30000);
    const appStateSub = AppState.addEventListener('change', (next) => {
      if (next === 'active') void heartbeat();
    });
    const netSub = NetInfo.addEventListener((state) => {
      if (state.isConnected) void heartbeat();
    });

    return () => {
      cancelled = true;
      clearInterval(timer);
      appStateSub.remove();
      netSub();
    };
  }, [student, token]);

  const login = useCallback(async (credentials: { aadhaarNumber: string; dateOfBirth: string }) => {
    setLoading(true);
    try {
      const data = await loginStudent(
        credentials,
        currentToken.current || recoveryToken.current
      );
      identityVersion.current += 1;
      recoveryToken.current = data.token;
      currentToken.current = data.token;
      setStudent(data.student);
      setToken(data.token);
      setIsAuthenticated(true);
      setSessionError('');
      await saveStudentSession(data.student, data.token);
      return { success: true, data: data.student as Student };
    } catch (error: any) {
      return {
        success: false,
        message: error?.message || 'Unable to verify Aadhaar number and Date of Birth.',
      };
    } finally {
      setLoading(false);
    }
  }, []);

  const logout = useCallback(async () => {
    const oldToken = currentToken.current || recoveryToken.current;
    if (oldToken) {
      await logoutStudent(oldToken).catch(() => {});
    }
    identityVersion.current += 1;
    recoveryToken.current = null;
    currentToken.current = null;
    setStudent(null);
    setToken(null);
    setIsAuthenticated(false);
    setSessionError('');
    await clearStudentSession();
  }, []);

  return (
    <AuthContext.Provider
      value={{
        student,
        token,
        isAuthenticated,
        loading,
        authLoading,
        sessionError,
        login,
        logout,
        clearSessionError: () => setSessionError(''),
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth() {
  return useContext(AuthContext);
}

