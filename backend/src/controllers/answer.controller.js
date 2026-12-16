const supabase = require("../config/examSupabase");
const {
    SESSION_FORBIDDEN_BODY, attemptRpcError, getAttemptQuestion,
    getAttemptSubjects, displayAttemptQuestion, attemptTiming
} = require("./_examShared");
const { isUuid } = require("../utils/validation");

const MAX_CACHE_ENTRIES = 10000;
const MUTATION_TTL_MS = 30 * 60 * 1000;
const MUTATION_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;

// Bounded in-process caches to prevent out-of-order delayed drafts from
// overwriting newer selections and to make network retries on advance=true
// idempotent after RDS commits the answer.
const latestDraftSeq = new Map();
const committedAdvanceMutations = new Map();

function setBoundedCache(map, key, value) {
    if (map.has(key)) map.delete(key);
    else if (map.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = map.keys().next().value;
        if (oldestKey !== undefined) map.delete(oldestKey);
    }
    map.set(key, value);
}

// The database locks the device lease and attempt, validates the current
// question, saves its answer and advances its pointer in one transaction.
async function writeAnswer(req, res, advance) {
    try {
        const { sessionId, questionId, selectedOption, clientMutationId, clientSeq } = req.body;
        if (!isUuid(sessionId) || !isUuid(questionId)) {
            return res.status(400).json({ success: false, message: "Valid session ID and question ID are required" });
        }
        if (selectedOption != null && !["A", "B", "C", "D"].includes(selectedOption)) {
            return res.status(400).json({ success: false, message: "Selected option must be A, B, C or D" });
        }
        if (clientMutationId !== undefined && clientMutationId !== null) {
            if (typeof clientMutationId !== "string" || !MUTATION_ID_RE.test(clientMutationId)) {
                return res.status(400).json({ success: false, message: "Invalid clientMutationId" });
            }
        }

        const normalizedOption = selectedOption ?? null;

        if (!advance && Number.isInteger(clientSeq) && clientSeq >= 0) {
            const seqKey = `${sessionId}:${questionId}`;
            const committedSeq = latestDraftSeq.get(seqKey);
            if (committedSeq !== undefined && clientSeq < committedSeq) {
                return res.json({
                    success: true,
                    staleIgnored: true,
                    draftSaved: false,
                    serverTime: new Date().toISOString()
                });
            }
        }

        const mutationKey = advance && clientMutationId
            ? `${sessionId}:${questionId}:${clientMutationId}`
            : null;
        if (mutationKey && committedAdvanceMutations.has(mutationKey)) {
            const cached = committedAdvanceMutations.get(mutationKey);
            if (Date.now() - cached.ts <= MUTATION_TTL_MS) {
                if (cached.selectedOption !== normalizedOption) {
                    return res.status(409).json({
                        success: false,
                        code: "MUTATION_CONFLICT",
                        message: "Conflicting answer selection for this request ID."
                    });
                }
                const [{ data: sess }, { data: ans }] = await Promise.all([
                    supabase.from("exam_sessions").select("id, candidate_id").eq("id", sessionId).maybeSingle(),
                    supabase.from("exam_answers").select("selected_option").eq("session_id", sessionId).eq("question_id", questionId).maybeSingle()
                ]);
                if (sess?.candidate_id === req.student.candidateId && ans && (ans.selected_option ?? null) === normalizedOption) {
                    return res.json({ ...cached.payload, idempotentReplay: true });
                }
            }
            committedAdvanceMutations.delete(mutationKey);
        }

        const { data, error } = await supabase.rpc("save_exam_answer", {
            p_session_id: sessionId, p_candidate_id: req.student.candidateId,
            p_login_session_id: req.student.loginSessionId, p_question_id: questionId,
            p_selected_option: normalizedOption, p_advance: advance
        });
        if (error) throw error;
        const failure = attemptRpcError(data);
        if (failure) return res.status(failure.status).json({ success: false, code: failure.code,
            message: failure.message, status: failure.attemptStatus });

        if (!advance && Number.isInteger(clientSeq) && clientSeq >= 0) {
            setBoundedCache(latestDraftSeq, `${sessionId}:${questionId}`, clientSeq);
        }

        if (!advance && !data.examComplete) return res.json({ success: true,
            selectedOption: data.selectedOption, serverTime: data.serverTime, draftSaved: true });
        let nextQuestion = null;
        let timing = { serverTime: data.serverTime, remainingSeconds: 0 };
        if (!data.examComplete && data.session) {
            const [row, subjects] = await Promise.all([getAttemptQuestion(data.session), getAttemptSubjects(sessionId)]);
            nextQuestion = displayAttemptQuestion(row, subjects);
            timing = attemptTiming(data.session);
        }
        const payload = {
            success: true, message: data.autoSubmitted ? "Examination submitted successfully" : "Answer saved",
            timedOut: Boolean(data.timedOut), autoSubmitted: Boolean(data.autoSubmitted),
            status: data.status, submittedAt: data.submittedAt,
            sectionComplete: Boolean(data.sectionComplete), examComplete: Boolean(data.examComplete),
            nextSubjectIndex: data.nextSubjectIndex ?? null, nextQuestionIndex: data.nextQuestionIndex ?? null,
            sequenceNumber: nextQuestion?.sequenceNumber ?? null,
            totalQuestions: data.totalQuestions ?? data.session?.total_questions, nextQuestion, ...timing
        };
        if (mutationKey) {
            setBoundedCache(committedAdvanceMutations, mutationKey, {
                selectedOption: normalizedOption,
                payload,
                ts: Date.now()
            });
        }
        return res.json(payload);
    } catch (error) {
        console.error("[writeAnswer] error:", error);
        return res.status(503).json({ success: false,
            message: "Unable to save your answer. Reconnect and restore the current question before continuing." });
    }
}

const saveAnswer = (req, res) => writeAnswer(req, res, true);
const saveDraft = (req, res) => writeAnswer(req, res, false);

// Saved selections only; neither question content nor correctness is exposed.
const getMyAnswers = async (req, res) => {
    try {
        const { sessionId } = req.params;
        if (!isUuid(sessionId)) return res.status(404).json({ success: false, message: "Exam session not found" });
        const { data: session, error: sessionError } = await supabase.from("exam_sessions")
            .select("id, candidate_id").eq("id", sessionId).maybeSingle();
        if (sessionError) throw sessionError;
        if (!session) return res.status(404).json({ success: false, message: "Exam session not found" });
        if (session.candidate_id !== req.student.candidateId) return res.status(403).json(SESSION_FORBIDDEN_BODY);
        const [{ data: answers, error }, { data: sequence, error: sequenceError }] = await Promise.all([
            supabase.from("exam_answers").select("question_id, subject_id, selected_option, is_attempted").eq("session_id", sessionId),
            supabase.from("exam_attempt_questions").select("question_id, subject_key, question_index, position").eq("session_id", sessionId)
        ]);
        if (error) throw error;
        if (sequenceError) throw sequenceError;
        const positions = new Map((sequence || []).map((row) => [row.question_id, row]));
        return res.json({ success: true, answers: (answers || []).map((answer) => {
            const row = positions.get(answer.question_id);
            return { questionId: answer.question_id, subjectId: answer.subject_id,
                subjectKey: row?.subject_key ?? null, questionNumber: row ? row.question_index + 1 : null,
                sequenceNumber: row ? row.position + 1 : null,
                selectedOption: answer.selected_option, isAttempted: answer.is_attempted };
        }) });
    } catch (error) {
        console.error("[getMyAnswers] error:", error);
        return res.status(503).json({ success: false, message: "Unable to fetch saved answers" });
    }
};

module.exports = { saveAnswer, saveDraft, getMyAnswers };
