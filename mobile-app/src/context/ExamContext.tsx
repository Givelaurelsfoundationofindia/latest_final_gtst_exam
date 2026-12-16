import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { AuthContext } from './AuthContext';
import { QUESTION_SECONDS } from '../utils/constants';
import { createCountdown, readCountdown, type CountdownAnchor } from '../utils/examClock';
import { generateUuid } from '../utils/proctoringQueue';
import { readPendingAnswer, writePendingAnswer, type PendingAnswerDraft } from '../store/storage';
import {
  fetchCurrentQuestion,
  fetchExamInfo,
  fetchExamNavigation,
  saveExamAnswer,
  startExamSession,
  submitExamSession,
  updateExamAnswer,
} from '../services/examService';
import type {
  ActiveQuestion,
  DraftStatus,
  NavigationQuestionItem,
  OptionLetter,
  SubjectSummary,
  WaitingForStart,
} from '../types';

const LETTERS: OptionLetter[] = ['A', 'B', 'C', 'D'];

function buildQuestion(question: any, subject: any, response: any): ActiveQuestion | null {
  if (!question || !subject) return null;
  return {
    id: question.id,
    questionNumber: question.questionNumber,
    questionText: question.questionText,
    passage: question.passage,
    options: LETTERS.map((letter) => question.options[letter]),
    marks: question.marks,
    subjectId: subject.subjectId,
    subjectKey: subject.subjectKey,
    subjectName: subject.subjectName,
    questionCountInSubject: subject.questionCount,
    sequenceNumber: response.sequenceNumber ?? question.sequenceNumber,
  };
}

export interface ExamBanner {
  id: string;
  type: 'info' | 'danger' | 'offline';
  text: string;
}

export interface ExamInitError {
  message: string;
  status: number | null;
  data: any;
}

export interface ExamInitResult {
  success: boolean;
  submitted?: boolean;
  examComplete?: boolean;
  waiting?: boolean;
  sectionComplete?: boolean;
  autoSubmitted?: boolean;
  error?: any;
}

export interface ExamContextValue {
  sessionId: string | null;
  examMeta: any;
  subjectsMeta: SubjectSummary[];
  currentQuestion: ActiveQuestion | null;
  sectionIdx: number;
  qIdx: number;
  answers: Record<string, { sel: number | null }>;
  timeLeft: number;
  submitted: boolean;
  submitTime: string | null;
  showSubmitConfirm: boolean;
  setShowSubmitConfirm: React.Dispatch<React.SetStateAction<boolean>>;
  banners: ExamBanner[];
  setBanners: React.Dispatch<React.SetStateAction<ExamBanner[]>>;
  saveToastOn: boolean;
  setSaveToastOn: React.Dispatch<React.SetStateAction<boolean>>;
  getAns: (questionId: string) => { sel: number | null };
  setAns: (questionId: string, patch: { sel: number | null }) => void;
  saveAnswerDraft: (questionId: string, selectedOption: OptionLetter | null) => Promise<any>;
  questionItems: NavigationQuestionItem[];
  answeredCountFor: (subjectKey: string) => number;
  totalAnsweredCount: () => number;
  resetExam: () => void;
  draftStatus: DraftStatus;
  examLoading: boolean;
  examInitError: ExamInitError | null;
  setExamInitError: React.Dispatch<React.SetStateAction<ExamInitError | null>>;
  examComplete: boolean;
  initExam: () => Promise<ExamInitResult>;
  syncExam: () => Promise<void>;
  lockAnswerAndAdvance: (timeSpentSeconds: number) => Promise<any>;
  finalizeSubmission: () => Promise<any>;
  waitingForStart: WaitingForStart | null;
  examTimeLeft: number | null;
  examEndAt: string | null;
}

export const ExamContext = createContext<ExamContextValue>(null as any);

export const ExamProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { token, student } = useContext(AuthContext);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [examMeta, setExamMeta] = useState<any>(null);
  const [subjectsMeta, setSubjectsMeta] = useState<SubjectSummary[]>([]);
  const [currentQuestion, setCurrentQuestion] = useState<ActiveQuestion | null>(null);
  const [questionItems, setQuestionItems] = useState<NavigationQuestionItem[]>([]);
  const [answers, setAnswers] = useState<Record<string, { sel: number | null }>>({});
  const [sectionIdx, setSectionIdx] = useState(0);
  const [qIdx, setQIdx] = useState(0);
  const [timeLeft, setTimeLeft] = useState(QUESTION_SECONDS);
  const [examTimeLeft, setExamTimeLeft] = useState<number | null>(null);
  const [examEndAt, setExamEndAt] = useState<string | null>(null);
  const [waitingForStart, setWaitingForStart] = useState<WaitingForStart | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [submitTime, setSubmitTime] = useState<string | null>(null);
  const [showSubmitConfirm, setShowSubmitConfirm] = useState(false);
  const [banners, setBanners] = useState<ExamBanner[]>([]);
  const [saveToastOn, setSaveToastOn] = useState(false);
  const [examLoading, setExamLoading] = useState(true);
  const [examInitError, setExamInitError] = useState<ExamInitError | null>(null);
  const [examComplete, setExamComplete] = useState(false);
  const [draftStatus, setDraftStatus] = useState<DraftStatus>('idle');

  const clocks = useRef<{ question: CountdownAnchor | null; exam: CountdownAnchor | null }>({
    question: null,
    exam: null,
  });
  const draftQueue = useRef<Promise<any>>(Promise.resolve());
  const draftSeq = useRef(0);
  const advanceMutation = useRef<{ key: string | null; id: string | null }>({ key: null, id: null });
  const pendingDraft = useRef<PendingAnswerDraft | null>(null);
  const activeQuestion = useRef<ActiveQuestion | null>(null);
  const activeSession = useRef<string | null>(null);
  const generation = useRef(0);
  const syncing = useRef(false);
  const stateVersion = useRef(0);
  const advancing = useRef(false);
  const finalizing = useRef<Promise<any> | null>(null);
  const latestAnswers = useRef(answers);

  latestAnswers.current = answers;
  activeQuestion.current = currentQuestion;
  activeSession.current = sessionId;

  const syncClocks = useCallback((response: any) => {
    if (response?.remainingSeconds != null) {
      clocks.current.question = createCountdown(response.remainingSeconds);
      setTimeLeft(readCountdown(clocks.current.question) ?? 0);
    }
    if (response?.examTiming) {
      clocks.current.exam = createCountdown(response.examTiming.remainingSeconds);
      setExamTimeLeft(readCountdown(clocks.current.exam));
      setExamEndAt(response.examTiming.examEndAt ?? null);
    }
  }, []);

  useEffect(() => {
    const timer = setInterval(() => {
      if (clocks.current.question) {
        setTimeLeft(readCountdown(clocks.current.question) ?? 0);
      }
      if (clocks.current.exam) {
        setExamTimeLeft(readCountdown(clocks.current.exam));
      }
    }, 250);
    return () => clearInterval(timer);
  }, []);

  const markSubmitted = useCallback((response: any = {}) => {
    setSubmitted(true);
    setSubmitTime(response.submittedAt || response.session?.submittedAt || null);
    setExamComplete(true);
    setCurrentQuestion(null);
    clocks.current = { question: null, exam: null };
    void writePendingAnswer(activeSession.current, null);
    pendingDraft.current = null;
  }, []);

  const applyCurrent = useCallback(
    async (response: any, attemptId: string | null) => {
      syncClocks(response);
      if (response.autoSubmitted || response.submitted || response.status === 'SUBMITTED') {
        markSubmitted(response);
        return;
      }
      if (response.examComplete) {
        setCurrentQuestion(null);
        setExamComplete(true);
        clocks.current.question = null;
        return;
      }
      const question = buildQuestion(
        response.question || response.nextQuestion,
        response.subject || response.nextQuestion?.subject,
        response
      );
      if (!question) return;
      const changed = activeQuestion.current?.id !== question.id;
      setCurrentQuestion(question);
      setSectionIdx(response.subjectIndex ?? response.nextSubjectIndex ?? 0);
      setQIdx(response.questionIndex ?? response.nextQuestionIndex ?? 0);
      setExamComplete(false);

      const storedPending = await readPendingAnswer(attemptId);
      const pending = pendingDraft.current || storedPending;
      const selectedOption =
        pending?.questionId === question.id
          ? pending.selectedOption
          : response.selectedOption ?? response.question?.selectedOption ?? null;

      if (pending?.questionId === question.id) {
        pendingDraft.current = pending;
        setDraftStatus('pending');
      } else if (changed) {
        pendingDraft.current = null;
        void writePendingAnswer(attemptId, null);
        setDraftStatus('idle');
      }

      if (changed || !pendingDraft.current) {
        setAnswers((old) => ({
          ...old,
          [question.id]: { sel: selectedOption == null ? null : LETTERS.indexOf(selectedOption) },
        }));
      }
    },
    [syncClocks, markSubmitted]
  );

  const getAns = (questionId: string) => answers[questionId] || { sel: null };

  const setAns = (questionId: string, patch: { sel: number | null }) => {
    if (finalizing.current) return;
    stateVersion.current += 1;
    const next = {
      ...latestAnswers.current,
      [questionId]: { ...(latestAnswers.current[questionId] || { sel: null }), ...patch },
    };
    latestAnswers.current = next;
    setAnswers(next);
  };

  const saveAnswerDraft = useCallback(
    (questionId: string, selectedOption: OptionLetter | null) => {
      const attemptId = activeSession.current;
      const epoch = generation.current;
      if (!token || !attemptId) return Promise.resolve();
      const draft: PendingAnswerDraft = { questionId, selectedOption };
      const seq = ++draftSeq.current;
      pendingDraft.current = draft;
      void writePendingAnswer(attemptId, draft);
      setDraftStatus('saving');

      const operation = draftQueue.current
        .catch(() => {})
        .then(async () => {
          if (epoch !== generation.current || activeQuestion.current?.id !== questionId) return;
          const response = await updateExamAnswer(token, {
            sessionId: attemptId,
            questionId,
            selectedOption,
            clientSeq: seq,
          });
          if (epoch !== generation.current) return response;
          if (response.autoSubmitted) markSubmitted(response);
          if (pendingDraft.current === draft) {
            pendingDraft.current = null;
            void writePendingAnswer(attemptId, null);
            setDraftStatus('saved');
          }
          setQuestionItems((items) =>
            items.map((item) =>
              item.id === questionId
                ? { ...item, answer: selectedOption, answered: selectedOption !== null }
                : item
            )
          );
          return response;
        })
        .catch((error: any) => {
          if (epoch === generation.current && pendingDraft.current === draft) {
            setDraftStatus(error.status === 0 ? 'pending' : 'error');
            if (
              error.status === 401 ||
              ['BLOCKED', 'PAUSED', 'TERMINATED'].includes(error.data?.status) ||
              error.data?.code === 'SESSION_ACTIVE'
            ) {
              setExamInitError({ message: error.message, status: error.status, data: error.data });
            }
          }
          throw error;
        });

      draftQueue.current = operation;
      return operation;
    },
    [token, markSubmitted]
  );

  const initExam = useCallback(async () => {
    if (!token) return { success: false };
    const epoch = generation.current;
    setExamLoading(true);
    setExamInitError(null);
    try {
      const start = await startExamSession(token);
      if (epoch !== generation.current) return { success: false };
      if (start.waiting) {
        setWaitingForStart({
          examStartAt: start.examStartAt,
          serverTime: start.serverTime,
          fetchedAtClientMs: Date.now(),
        });
        return { success: true, waiting: true };
      }
      setWaitingForStart(null);
      const id = start.session.id;
      activeSession.current = id;
      setSessionId(id);
      setExamMeta(start.exam);
      syncClocks(start);

      const [info, navigation] = await Promise.all([
        fetchExamInfo(token),
        fetchExamNavigation(token, id),
      ]);
      if (epoch !== generation.current) return { success: false };

      setSubjectsMeta(info.subjects.slice().sort((a, b) => a.displayOrder - b.displayOrder));
      const items = navigation.questions || [];
      setQuestionItems(items);

      const restored: Record<string, { sel: number | null }> = {};
      items.forEach((item) => {
        restored[item.id] = { sel: item.answer ? LETTERS.indexOf(item.answer) : null };
      });
      const pending = await readPendingAnswer(id);
      if (pending && items.some((item) => item.id === pending.questionId && !item.locked)) {
        pendingDraft.current = pending;
        restored[pending.questionId] = {
          sel: pending.selectedOption ? LETTERS.indexOf(pending.selectedOption) : null,
        };
      }
      setAnswers(restored);
      latestAnswers.current = restored;

      const current = await fetchCurrentQuestion(token);
      if (epoch !== generation.current) return { success: false };
      await applyCurrent(current, id);
      if (current.autoSubmitted || current.submitted || start.session.status === 'SUBMITTED') {
        markSubmitted(current);
        return { success: true, examComplete: true, submitted: true };
      }
      return { success: true, examComplete: Boolean(current.examComplete) };
    } catch (error: any) {
      if (epoch !== generation.current) return { success: false };
      if (error.data?.status === 'SUBMITTED' || error.data?.submittedAt) {
        markSubmitted(error.data);
        return { success: true, examComplete: true, submitted: true };
      }
      setExamInitError({
        message: error.message || 'Unable to load the examination.',
        status: error.status ?? null,
        data: error.data || null,
      });
      return { success: false, error };
    } finally {
      if (epoch === generation.current) setExamLoading(false);
    }
  }, [token, applyCurrent, syncClocks, markSubmitted]);

  const syncExam = useCallback(async () => {
    if (!token || !activeSession.current || syncing.current || advancing.current) return;
    syncing.current = true;
    const epoch = generation.current;
    try {
      const draft = pendingDraft.current;
      if (draft && activeQuestion.current?.id === draft.questionId) {
        await saveAnswerDraft(draft.questionId, draft.selectedOption).catch((error: any) => {
          if (error.status !== 0 && error.status !== 409) throw error;
        });
      }
      const version = stateVersion.current;
      const response = await fetchCurrentQuestion(token);
      if (epoch === generation.current && version === stateVersion.current && !advancing.current) {
        await applyCurrent(response, activeSession.current);
      }
    } catch (error: any) {
      if (epoch === generation.current) {
        if (error.data?.status === 'SUBMITTED' || error.data?.submittedAt) markSubmitted(error.data);
        else if (error.status !== 0) {
          setExamInitError({ message: error.message, status: error.status, data: error.data });
        }
      }
    } finally {
      syncing.current = false;
    }
  }, [token, applyCurrent, saveAnswerDraft, markSubmitted]);

  useEffect(() => {
    if (!sessionId || submitted) return undefined;
    const timer = setInterval(() => void syncExam(), 30000);
    const appSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void syncExam();
    });
    const netSub = NetInfo.addEventListener((state) => {
      if (state.isConnected) void syncExam();
    });
    return () => {
      clearInterval(timer);
      appSub.remove();
      netSub();
    };
  }, [sessionId, submitted, syncExam]);

  const lockAnswerAndAdvance = useCallback(
    async (timeSpentSeconds: number) => {
      if (advancing.current) throw new Error('Your answer is being saved. Please wait.');
      const question = activeQuestion.current;
      if (!question || !token || !activeSession.current) {
        throw new Error('No active question to save');
      }
      const epoch = generation.current;
      advancing.current = true;
      stateVersion.current += 1;
      try {
        await draftQueue.current.catch(() => {});
        const selected = latestAnswers.current[question.id]?.sel;
        const selectedOption = selected == null ? null : LETTERS[selected];
        const mutationKey = `${activeSession.current}:${question.id}`;
        if (advanceMutation.current.key !== mutationKey) {
          advanceMutation.current = { key: mutationKey, id: generateUuid() };
        }
        const response = await saveExamAnswer(token, {
          sessionId: activeSession.current,
          questionId: question.id,
          selectedOption,
          timeSpentSeconds,
          clientMutationId: advanceMutation.current.id || undefined,
        });
        if (epoch !== generation.current) return response;
        advanceMutation.current = { key: null, id: null };
        setQuestionItems((items) =>
          items.map((item) =>
            item.id === question.id
              ? {
                  ...item,
                  locked: true,
                  visited: true,
                  answer: selectedOption,
                  answered: selectedOption !== null,
                }
              : item
          )
        );
        pendingDraft.current = null;
        void writePendingAnswer(activeSession.current, null);
        setDraftStatus('idle');
        if (response.nextQuestion) {
          await applyCurrent(response, activeSession.current);
        } else if (response.autoSubmitted || response.submitted) {
          markSubmitted(response);
        } else {
          syncClocks(response);
          setExamComplete(true);
          setCurrentQuestion(null);
          clocks.current.question = null;
        }
        return response;
      } finally {
        advancing.current = false;
      }
    },
    [token, applyCurrent, syncClocks, markSubmitted]
  );

  const finalizeSubmission = useCallback(() => {
    if (finalizing.current) return finalizing.current;
    if (advancing.current) {
      return Promise.reject(new Error('Your answer is being saved. Please wait.'));
    }
    const epoch = generation.current;
    const attemptId = activeSession.current;
    if (!attemptId || !token) {
      return Promise.reject(new Error('Please restore your examination before submitting.'));
    }
    advancing.current = true;
    const ensureCurrentAttempt = () => {
      if (epoch !== generation.current || activeSession.current !== attemptId) {
        throw new Error('Your examination session changed. Please restore it before submitting.');
      }
    };
    const operation = (async () => {
      await draftQueue.current.catch(() => {});
      ensureCurrentAttempt();
      const draft = pendingDraft.current || (await readPendingAnswer(attemptId));
      if (draft) {
        if (activeQuestion.current?.id !== draft.questionId) {
          throw new Error('Please restore your pending answer before submitting.');
        }
        const saved = await saveAnswerDraft(draft.questionId, draft.selectedOption);
        ensureCurrentAttempt();
        if (saved?.autoSubmitted || saved?.submitted || saved?.status === 'SUBMITTED') {
          return saved;
        }
      }
      ensureCurrentAttempt();
      const response = await submitExamSession(token, attemptId);
      ensureCurrentAttempt();
      markSubmitted(response);
      return response;
    })().finally(() => {
      if (epoch === generation.current) {
        advancing.current = false;
        finalizing.current = null;
      }
    });
    finalizing.current = operation;
    return operation;
  }, [token, markSubmitted, saveAnswerDraft]);

  const resetExam = useCallback(() => {
    generation.current += 1;
    setSessionId(null);
    setExamMeta(null);
    setSubjectsMeta([]);
    setCurrentQuestion(null);
    setQuestionItems([]);
    setAnswers({});
    latestAnswers.current = {};
    setSectionIdx(0);
    setQIdx(0);
    setTimeLeft(QUESTION_SECONDS);
    setSubmitted(false);
    setSubmitTime(null);
    setShowSubmitConfirm(false);
    setBanners([]);
    setSaveToastOn(false);
    setExamLoading(true);
    setExamInitError(null);
    setExamComplete(false);
    setWaitingForStart(null);
    setExamTimeLeft(null);
    setExamEndAt(null);
    clocks.current = { question: null, exam: null };
    pendingDraft.current = null;
    activeQuestion.current = null;
    activeSession.current = null;
    setDraftStatus('idle');
    draftQueue.current = Promise.resolve();
    draftSeq.current = 0;
    advanceMutation.current = { key: null, id: null };
    advancing.current = false;
    finalizing.current = null;
  }, []);

  useLayoutEffect(resetExam, [student?.registrationId, resetExam]);

  const answeredCountFor = (subjectKey: string) =>
    questionItems.filter(
      (item) => item.subjectKey === subjectKey && (answers[item.id]?.sel ?? null) !== null
    ).length;

  const totalAnsweredCount = () =>
    questionItems.filter((item) => (answers[item.id]?.sel ?? null) !== null).length;

  return (
    <ExamContext.Provider
      value={{
        sessionId,
        examMeta,
        subjectsMeta,
        currentQuestion,
        sectionIdx,
        qIdx,
        answers,
        timeLeft,
        submitted,
        submitTime,
        showSubmitConfirm,
        setShowSubmitConfirm,
        banners,
        setBanners,
        saveToastOn,
        setSaveToastOn,
        getAns,
        setAns,
        saveAnswerDraft,
        questionItems,
        answeredCountFor,
        totalAnsweredCount,
        resetExam,
        draftStatus,
        examLoading,
        examInitError,
        setExamInitError,
        examComplete,
        initExam,
        syncExam,
        lockAnswerAndAdvance,
        finalizeSubmission,
        waitingForStart,
        examTimeLeft,
        examEndAt,
      }}
    >
      {children}
    </ExamContext.Provider>
  );
};

export function useExam() {
  return useContext(ExamContext);
}
