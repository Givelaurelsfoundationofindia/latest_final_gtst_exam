import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { OptionLetter, Student } from '../types';

const TOKEN_KEY = 'gtst_student_jwt_v1';
const STUDENT_PROFILE_KEY = 'gtst_student_profile_v1';
const GATES_KEY = 'gtst_exam_gates_v1';
const INSTANCE_ID_KEY = 'gtst_exam_instance_id_v1';
const PRIVACY_KEY = 'gtst_live_invigilation_privacy_v1';
const pendingAnswerKey = (sessionId: string) => `gtst_pending_answer_${sessionId}`;

export interface StoredGates {
  systemCheckComplete: boolean;
  proctoringAcknowledged: boolean;
}

export async function saveStudentSession(student: Student, token: string): Promise<void> {
  await SecureStore.setItemAsync(TOKEN_KEY, token);
  await AsyncStorage.setItem(STUDENT_PROFILE_KEY, JSON.stringify(student));
}

export async function saveStudentTokenOnly(token: string): Promise<void> {
  await SecureStore.setItemAsync(TOKEN_KEY, token);
}

export async function loadStudentSession(): Promise<{ student: Student; token: string } | null> {
  try {
    const [token, rawStudent] = await Promise.all([
      SecureStore.getItemAsync(TOKEN_KEY),
      AsyncStorage.getItem(STUDENT_PROFILE_KEY),
    ]);
    if (!token || !rawStudent) return null;
    const student = JSON.parse(rawStudent) as Student;
    if (!student?.registrationId) return null;
    return { student, token };
  } catch {
    return null;
  }
}

export async function clearStudentSession(): Promise<void> {
  await Promise.all([
    SecureStore.deleteItemAsync(TOKEN_KEY).catch(() => {}),
    AsyncStorage.removeItem(STUDENT_PROFILE_KEY).catch(() => {}),
    AsyncStorage.removeItem(GATES_KEY).catch(() => {}),
  ]);
}

export async function loadGates(registrationId: string | null): Promise<StoredGates> {
  if (!registrationId) return { systemCheckComplete: false, proctoringAcknowledged: false };
  try {
    const raw = await AsyncStorage.getItem(GATES_KEY);
    if (!raw) return { systemCheckComplete: false, proctoringAcknowledged: false };
    const parsed = JSON.parse(raw);
    if (parsed?.registrationId !== registrationId) {
      return { systemCheckComplete: false, proctoringAcknowledged: false };
    }
    return {
      systemCheckComplete: Boolean(parsed.systemCheckComplete),
      proctoringAcknowledged: Boolean(parsed.proctoringAcknowledged),
    };
  } catch {
    return { systemCheckComplete: false, proctoringAcknowledged: false };
  }
}

export async function saveGates(registrationId: string | null, gates: StoredGates): Promise<void> {
  try {
    if (!registrationId) {
      await AsyncStorage.removeItem(GATES_KEY);
      return;
    }
    await AsyncStorage.setItem(GATES_KEY, JSON.stringify({ registrationId, ...gates }));
  } catch {
    // In-memory gates remain active if storage write fails.
  }
}

export interface PendingAnswerDraft {
  questionId: string;
  selectedOption: OptionLetter | null;
}

export async function readPendingAnswer(sessionId: string | null): Promise<PendingAnswerDraft | null> {
  if (!sessionId) return null;
  try {
    const raw = await AsyncStorage.getItem(pendingAnswerKey(sessionId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.questionId) return null;
    return parsed as PendingAnswerDraft;
  } catch {
    return null;
  }
}

export async function writePendingAnswer(sessionId: string | null, value: PendingAnswerDraft | null): Promise<void> {
  if (!sessionId) return;
  try {
    if (value) await AsyncStorage.setItem(pendingAnswerKey(sessionId), JSON.stringify(value));
    else await AsyncStorage.removeItem(pendingAnswerKey(sessionId));
  } catch {
    // Non-fatal
  }
}

export async function getOrCreateAppInstanceId(): Promise<string> {
  try {
    let existing = await AsyncStorage.getItem(INSTANCE_ID_KEY);
    if (!existing) {
      existing = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      await AsyncStorage.setItem(INSTANCE_ID_KEY, existing);
    }
    return existing;
  } catch {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

export async function readPrivacyAccepted(): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(PRIVACY_KEY)) === 'true';
  } catch {
    return false;
  }
}

export async function writePrivacyAccepted(accepted: boolean): Promise<void> {
  try {
    await AsyncStorage.setItem(PRIVACY_KEY, accepted ? 'true' : 'false');
  } catch {
    // Non-fatal
  }
}

