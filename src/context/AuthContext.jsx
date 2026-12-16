import React, { createContext, useState, useEffect, useRef } from 'react';
import { apiPost } from '../components/utils/api';
import { MULTI_SHARD_ENABLED, loginCentralGtst, heartbeatCentralSession } from '../services/examService';

export const AuthContext = createContext();
const STORAGE_KEY = 'gtst_student_session';
const GATES_STORAGE_KEY = 'gtst_exam_gates';
function isTokenExpired(token) {
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now();
  } catch { return true; }
}
function persist(student, token, allocation = null) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ student, token, allocation })); } catch { /* In-memory login remains usable. */ }
}
export const AuthProvider = ({ children }) => {
  const [student, setStudent] = useState(null);
  const [token, setToken] = useState(null);
  const [allocation, setAllocation] = useState(null);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [authLoading, setAuthLoading] = useState(true);
  const [sessionError, setSessionError] = useState('');
  const recoveryToken = useRef(null);
  const currentToken = useRef(null);
  const identityVersion = useRef(0);
  currentToken.current = token;
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      if (saved?.student && saved?.token) {
        // A signed expired token can prove ownership only at credentialed login.
        recoveryToken.current = saved.token;
        if (!isTokenExpired(saved.token)) {
          setStudent(saved.student);
          setToken(saved.token);
          setAllocation(saved.allocation || null);
          setIsAuthenticated(true);
        }
      }
    } catch { /* Corrupt or inaccessible storage is treated as logged out. */ }
    setAuthLoading(false);
  }, []);

  useEffect(() => {
    if (!student || !token) return undefined;
    let cancelled = false;
    let busy = false;
    const version = identityVersion.current;
    const heartbeat = async () => {
      if (busy || !navigator.onLine) return;
      busy = true;
      try {
        const response = MULTI_SHARD_ENABLED
          ? await heartbeatCentralSession(currentToken.current)
          : await apiPost('/api/exam/auth/heartbeat', undefined, currentToken.current);
        if (cancelled || identityVersion.current !== version) return;
        if (response.token) {
          recoveryToken.current = response.token; currentToken.current = response.token;
          setToken(response.token); persist(student, response.token, allocation);
        }
      } catch (error) {
        if (!cancelled && identityVersion.current === version && [401, 409].includes(error.status)) {
          recoveryToken.current = currentToken.current;
          setSessionError(error.message || 'Your session has expired. Please log in again to resume.');
          setStudent(null); setToken(null); setIsAuthenticated(false);
        }
      } finally { busy = false; }
    };
    heartbeat();
    const timer = setInterval(heartbeat, 30000);
    const visible = () => { if (!document.hidden) heartbeat(); };
    window.addEventListener('online', heartbeat);
    document.addEventListener('visibilitychange', visible);
    return () => { cancelled = true; clearInterval(timer); window.removeEventListener('online', heartbeat); document.removeEventListener('visibilitychange', visible); };
  }, [student, token]);

  const login = async (credentials) => {
    setLoading(true);
    try {
      const priorToken = currentToken.current || recoveryToken.current;
      const data = MULTI_SHARD_ENABLED
        ? await loginCentralGtst(credentials, priorToken)
        : await apiPost('/api/exam/auth/login', credentials, priorToken);
      identityVersion.current += 1;
      recoveryToken.current = data.token; currentToken.current = data.token;
      const alloc = data.allocation || null;
      setStudent(data.student); setToken(data.token); setAllocation(alloc);
      setIsAuthenticated(true); setSessionError('');
      persist(data.student, data.token, alloc);
      return { success: true, data: data.student, allocation: alloc };
    } catch (error) {
      const code = error.data?.code || null;
      const defaultMsg = code === 'PAYMENT_NOT_COMPLETED'
        ? 'Examination fee payment is not completed. Only verified PAID or SUCCESS registrations can enter the exam.'
        : 'Unable to verify Aadhaar number and Date of Birth.';
      return { success: false, code, message: error.message || defaultMsg };
    } finally { setLoading(false); }
  };
  const logout = () => {
    const oldToken = currentToken.current || recoveryToken.current;
    if (oldToken) apiPost('/api/exam/auth/logout', undefined, oldToken).catch(() => {});
    identityVersion.current += 1;
    recoveryToken.current = null; currentToken.current = null;
    setStudent(null); setToken(null); setAllocation(null); setIsAuthenticated(false); setSessionError('');
    try { localStorage.removeItem(STORAGE_KEY); localStorage.removeItem(GATES_STORAGE_KEY); } catch { /* State already cleared. */ }
  };
  return <AuthContext.Provider value={{ student, token, allocation, isAuthenticated, loading, authLoading, sessionError, login, logout }}>{children}</AuthContext.Provider>;
};

