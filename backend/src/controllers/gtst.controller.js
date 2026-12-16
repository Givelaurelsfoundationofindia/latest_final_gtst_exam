const crypto = require("node:crypto");
const registrationSupabase = require("../config/registrationSupabase");
const examSupabase = require("../config/examSupabase");
const { getShardOrchestrator } = require("../sharding/shardOrchestrator");
const { decodeShardStudentToken, issueShardStudentToken } = require("../middleware/shardStudentAuth");
const { SESSION_ACTIVE_BODY } = require("../utils/studentSessions");
const {
    SESSION_FORBIDDEN_BODY,
    normalizeClassName,
    attemptRpcError,
    displayAttemptQuestion,
    attemptTiming
} = require("./_examShared");
const { isUuid } = require("../utils/validation");

const VERIFIED_PAYMENT_STATUSES = new Set(["SUCCESS", "PAID"]);
const EVENT_ID_RE = /^[a-zA-Z0-9_.:-]{8,128}$/;

function normalizeDateOfBirth(dobInputRaw) {
    const dobInput = typeof dobInputRaw === "string" ? dobInputRaw.trim() : "";
    let normalizedDob = dobInput;
    if (/^\d{2}[-/]\d{2}[-/]\d{4}$/.test(dobInput)) {
        const [d, m, y] = dobInput.split(/[-/]/);
        normalizedDob = `${y}-${m}-${d}`;
    } else {
        const monMatch = dobInput.match(/^(\d{1,2})[-/ ]([A-Za-z]{3,9})[-/ ](\d{4})$/);
        if (monMatch) {
            const monthMap = {
                jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
                jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12"
            };
            const [, d, mon, y] = monMatch;
            const m = monthMap[mon.slice(0, 3).toLowerCase()];
            if (m) normalizedDob = `${y}-${m}-${d.padStart(2, "0")}`;
        }
    }
    const valid =
        /^\d{4}-\d{2}-\d{2}$/.test(normalizedDob) &&
        !Number.isNaN(Date.parse(`${normalizedDob}T00:00:00Z`)) &&
        new Date(`${normalizedDob}T00:00:00Z`).toISOString().slice(0, 10) === normalizedDob;

    return valid ? normalizedDob : null;
}

function getRepoOrDefault(req) {
    if (req.shardContext?.repository) return req.shardContext.repository;
    const orchestrator = getShardOrchestrator();
    const shard = orchestrator.getShard(req.student?.shardId || "shard-1");
    if (shard?.repository) return shard.repository;
    if (!req.shardDegraded) return examSupabase;
    return null;
}

async function resolveShardActiveExamForClass(repo, studentClass) {
    const { data: exam, error: examErr } = await repo
        .from("exams")
        .select("id, exam_code, exam_name, status, seconds_per_question, exam_date, exam_start_at, duration_minutes")
        .eq("status", "ACTIVE")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

    if (examErr) throw examErr;
    if (!exam) return { exam: null, classRow: null, code: "NO_ACTIVE_EXAM" };

    const { data: classes, error: clsErr } = await repo
        .from("classes")
        .select("id, exam_id, class_name")
        .eq("exam_id", exam.id);
    if (clsErr) throw clsErr;

    const targetNum = normalizeClassName(studentClass);
    const matchedClass = (classes || []).find(
        (c) =>
            (targetNum !== null && normalizeClassName(c.class_name) === targetNum) ||
            String(c.class_name).trim().toLowerCase() === String(studentClass || "").trim().toLowerCase()
    );

    if (!matchedClass) {
        return { exam, classRow: null, code: "NO_CLASS_CONTENT" };
    }
    return { exam, classRow: matchedClass, code: null };
}

async function loadAttemptSubjectsFromRepo(repo, sessionId) {
    const { data, error } = await repo
        .from("exam_attempt_questions")
        .select("subject_id, subject_index, subject_key, subject_name, marks")
        .eq("session_id", sessionId)
        .order("position", { ascending: true });
    if (error) throw error;

    const subjects = new Map();
    for (const row of data || []) {
        if (!subjects.has(row.subject_id)) {
            subjects.set(row.subject_id, {
                id: row.subject_id,
                subjectIndex: row.subject_index,
                subject_key: row.subject_key,
                subject_name: row.subject_name,
                display_order: row.subject_index + 1,
                questionCount: 0,
                totalMarks: 0
            });
        }
        const sub = subjects.get(row.subject_id);
        sub.questionCount += 1;
        sub.totalMarks += row.marks || 0;
    }
    return [...subjects.values()];
}

async function loadCurrentQuestionFromRepo(repo, session) {
    const { data, error } = await repo
        .from("exam_attempt_questions")
        .select(
            "question_id, subject_id, subject_index, question_index, position, " +
            "subject_key, subject_name, question_number, question_text, passage, " +
            "option_a, option_b, option_c, option_d, marks"
        )
        .eq("session_id", session.id)
        .eq("position", session.current_position)
        .maybeSingle();
    if (error) throw error;
    return data;
}

async function syncAnswerEntryToRepo(repo, entry, { loginSessionId = null, bypassLease = false } = {}) {
    const { data, error } = await repo.rpc("save_versioned_exam_answer", {
        p_session_id: entry.sessionId,
        p_candidate_id: entry.candidateId,
        p_login_session_id: loginSessionId || crypto.randomUUID(),
        p_question_id: entry.questionId,
        p_selected_option: entry.selectedAnswer ?? null,
        p_answer_version: entry.answerVersion,
        p_event_id: entry.eventId,
        p_shard_id: entry.shardId,
        p_advance: Boolean(entry.advance),
        p_bypass_lease: Boolean(bypassLease)
    });
    if (error) throw error;
    const failure = attemptRpcError(data);
    if (failure) throw failure;
    return data;
}

// ============================================================================
// GET /api/gtst/backends/status (Admin Authenticated)
// ============================================================================
const getBackendsStatus = async (_req, res) => {
    try {
        const orchestrator = getShardOrchestrator();
        await orchestrator.refreshAllShardHealth();
        return res.json({
            success: true,
            serverTime: new Date().toISOString(),
            durabilityMode: orchestrator.journal.getDurabilityDescription(),
            journalConfigured: orchestrator.journal.isJournalConfigured(),
            allocationRegistryDriver: orchestrator.registry.driver,
            backends: orchestrator.getPublicBackendsStatus()
        });
    } catch (err) {
        console.error("[gtst.getBackendsStatus] error:", err.message);
        return res.status(500).json({ success: false, message: "Unable to query shard health status" });
    }
};

// ============================================================================
// POST /api/gtst/login
// Step 1: Verify credentials -> Step 2: Verify registration -> Step 3: Verify payment
// Step 4: Check existing allocation -> Step 5: Weighted healthy shard selection & atomic lock
// ============================================================================
const loginAndAllocate = async (req, res) => {
    try {
        const { aadhaarNumber, dateOfBirth, examCode } = req.body || {};
        const aadhaarInput = typeof aadhaarNumber === "string" ? aadhaarNumber.replace(/\s+/g, "") : "";
        const normalizedDob = normalizeDateOfBirth(dateOfBirth);

        if (!/^\d{12}$/.test(aadhaarInput) || !normalizedDob) {
            return res.status(400).json({
                success: false,
                message: "Enter a valid 12-digit Aadhaar number and Date of Birth"
            });
        }

        const aadhaarColumn = process.env.REGISTRATION_AADHAAR_COLUMN || "aadhaar_number";
        const dobColumn = process.env.REGISTRATION_DOB_COLUMN || "dob";
        const safeColumn = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
        if (!safeColumn.test(aadhaarColumn) || !safeColumn.test(dobColumn)) {
            return res.status(500).json({ success: false, message: "Server configuration error" });
        }

        const { data: matches, error: regError } = await registrationSupabase
            .from("registrations")
            .select("id, registration_id, hall_ticket_number, full_name, student_class, payment_status")
            .eq(aadhaarColumn, aadhaarInput)
            .eq(dobColumn, normalizedDob)
            .limit(2);

        if (regError) {
            console.error("[gtst.login] registration lookup error:", regError.message || "unknown");
            return res.status(503).json({
                success: false,
                code: "REGISTRATION_SERVICE_UNAVAILABLE",
                message: "Registration and fee verification service is temporarily unavailable. Please try again."
            });
        }
        if (matches?.length > 1) {
            return res.status(409).json({
                success: false,
                message: "Multiple matching registrations found. Please contact the examination helpdesk."
            });
        }

        const student = matches?.[0] ?? null;
        if (!student || !student.registration_id) {
            return res.status(401).json({
                success: false,
                message: "Aadhaar number or Date of Birth is incorrect"
            });
        }

        // Step 3: Verify trusted fee payment status strictly (SUCCESS or PAID only)
        const requirePayment = process.env.REQUIRE_GTST_PAYMENT_VERIFIED !== "false";
        const normalizedPayment = typeof student.payment_status === "string"
            ? student.payment_status.trim().toUpperCase()
            : "";
        if (requirePayment && !VERIFIED_PAYMENT_STATUSES.has(normalizedPayment)) {
            return res.status(403).json({
                success: false,
                code: "PAYMENT_NOT_COMPLETED",
                paymentStatus: student.payment_status || "UNPAID",
                message: "Examination fee payment is not completed. Only students with PAID or SUCCESS payment status can enter the exam."
            });
        }

        const orchestrator = getShardOrchestrator();
        const canonicalExamKey = typeof examCode === "string" && examCode.trim()
            ? examCode.trim()
            : (process.env.GTST_ACTIVE_EXAM_CODE || "GTST-2026");

        // Step 4 & 5: Reuse existing shard or allocate a healthy shard atomically
        const { allocation, created } = await orchestrator.registry.allocateAtomically({
            studentId: student.registration_id,
            examId: canonicalExamKey,
            metadata: { studentClass: student.student_class },
            selectShardFn: () => orchestrator.selectHealthyShard()
        });

        const shardId = allocation.shardId;
        const resolved = await orchestrator.resolveShardRepository(shardId, { allowFailover: true }).catch((err) => {
            // If running in pure remote HTTPS proxy mode without local repo
            const cfg = orchestrator.getShard(shardId);
            if (cfg?.backendUrl && !cfg.repository) return { mode: "REMOTE_HTTPS_SHARD", shardId, backendId: cfg.backendId, repository: null };
            throw err;
        });

        if (resolved.mode === "REMOTE_HTTPS_SHARD") {
            const proxied = await orchestrator.forwardToShardBackend(shardId, {
                method: "POST",
                path: "/api/exam/auth/login",
                body: { aadhaarNumber: aadhaarInput, dateOfBirth: normalizedDob }
            });
            return res.status(proxied.status).json({
                ...proxied.data,
                allocation: {
                    shardId,
                    backendId: allocation.backendId,
                    reused: !created,
                    assignedAt: allocation.assignedAt
                }
            });
        }

        const repo = resolved.repository || examSupabase;

        // Upsert candidate inside the assigned shard database
        let { data: candidate, error: candErr } = await repo
            .from("exam_candidates")
            .upsert(
                {
                    registration_id: student.registration_id,
                    full_name: student.full_name,
                    student_class: student.student_class,
                    hall_ticket_number: student.hall_ticket_number,
                    last_verified_at: new Date().toISOString()
                },
                { onConflict: "registration_id" }
            )
            .select("id")
            .single();

        if (candErr) {
            ({ data: candidate, error: candErr } = await repo
                .from("exam_candidates")
                .upsert(
                    {
                        registration_id: student.registration_id,
                        full_name: student.full_name,
                        student_class: student.student_class,
                        last_verified_at: new Date().toISOString()
                    },
                    { onConflict: "registration_id" }
                )
                .select("id")
                .single());
        }

        if (candErr || !candidate?.id) {
            throw candErr || new Error("Unable to initialize shard candidate record");
        }

        // Single-device lease inside the assigned shard
        const recoveryDecoded = decodeShardStudentToken(req, { allowExpired: true });
        const canRecover = Boolean(
            recoveryDecoded?.payload &&
            recoveryDecoded.payload.candidateId === candidate.id &&
            isUuid(recoveryDecoded.payload.loginSessionId)
        );
        const loginSessionId = canRecover ? recoveryDecoded.payload.loginSessionId : crypto.randomUUID();
        const issued = issueShardStudentToken({
            candidateId: candidate.id,
            registrationId: student.registration_id,
            studentClass: student.student_class,
            loginSessionId,
            shardId,
            examKey: canonicalExamKey
        });

        const { data: lease, error: leaseErr } = await repo.rpc("acquire_student_login_session", {
            p_candidate_id: candidate.id,
            p_login_session_id: loginSessionId,
            p_token_expires_at: issued.expiresAt
        });
        if (leaseErr) throw leaseErr;
        if (!lease?.active) {
            return res.status(409).json(SESSION_ACTIVE_BODY);
        }

        // Resolve live exam metadata from the assigned shard
        let examName = "Global Talent Scholarship Test Plus";
        let examDate = process.env.EXAM_DATE || "2026-10-11";
        const examCtx = await resolveShardActiveExamForClass(repo, student.student_class).catch(() => null);
        if (examCtx?.exam) {
            examName = examCtx.exam.exam_name || examName;
            examDate = examCtx.exam.exam_date || examDate;
        }

        orchestrator.recordAudit(created ? "ALLOCATION" : "ALLOCATION_REUSE", {
            studentId: student.registration_id,
            shardId,
            backendId: resolved.backendId,
            mode: resolved.mode
        });

        return res.json({
            success: true,
            message: "Login successful",
            token: issued.token,
            loginExpiresAt: issued.expiresAt,
            allocation: {
                shardId,
                backendId: resolved.backendId,
                reused: !created,
                assignedAt: allocation.assignedAt,
                recoveryMode: resolved.mode === "EC2_FAILOVER_VERIFIED_RDS"
            },
            student: {
                registrationId: student.registration_id,
                hallTicketNumber: student.hall_ticket_number,
                name: student.full_name,
                class: student.student_class,
                examName,
                examDate
            }
        });
    } catch (err) {
        console.error("[gtst.loginAndAllocate] error:", err.code || err.message);
        return res.status(err.status || 503).json({
            success: false,
            code: err.code || "ALLOCATION_UNAVAILABLE",
            message: err.status ? err.message : "Unable to complete login and shard allocation. Please retry."
        });
    }
};

// ============================================================================
// POST /api/gtst/allocate
// Starts or restores the student's single authoritative exam session on their
// permanently assigned shard and binds `session_id` in GTST_Student_Allocation.
// ============================================================================
const allocateSession = async (req, res) => {
    try {
        const orchestrator = getShardOrchestrator();
        const { candidateId, registrationId, studentClass, loginSessionId, shardId, examKey } = req.student;

        if (req.shardContext?.mode === "REMOTE_HTTPS_SHARD") {
            const proxied = await orchestrator.forwardToShardBackend(shardId, {
                method: "POST",
                path: "/api/exam/session/start",
                token: req.student.rawToken,
                body: {}
            });
            if (proxied.data?.session?.id) {
                await orchestrator.registry.bindSessionId(registrationId, examKey, {
                    sessionId: proxied.data.session.id,
                    candidateId
                });
            }
            return res.status(proxied.status).json({ ...proxied.data, shardId });
        }

        const repo = getRepoOrDefault(req);
        if (!repo) {
            return res.status(503).json({ success: false, code: "SHARD_UNAVAILABLE", message: "Assigned shard is unavailable" });
        }

        // 1. Check existing in-progress or submitted session for this student on their shard
        const { data: inProg, error: inProgErr } = await repo
            .from("exam_sessions")
            .select("*")
            .eq("candidate_id", candidateId)
            .in("status", ["IN_PROGRESS", "PAUSED"])
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
        if (inProgErr) throw inProgErr;

        let session = inProg;
        let exam = null;

        if (session) {
            const { data: ex } = await repo
                .from("exams")
                .select("id, exam_code, exam_name, status, seconds_per_question")
                .eq("id", session.exam_id)
                .maybeSingle();
            exam = ex;
        } else {
            const ctx = await resolveShardActiveExamForClass(repo, studentClass);
            if (ctx.code === "NO_ACTIVE_EXAM") {
                return res.status(404).json({ success: false, message: "No active exam is configured on this shard" });
            }
            if (ctx.code === "NO_CLASS_CONTENT") {
                return res.status(404).json({ success: false, message: "No exam content is available yet for your class" });
            }
            exam = ctx.exam;

            const { data: existingAny } = await repo
                .from("exam_sessions")
                .select("*")
                .eq("candidate_id", candidateId)
                .eq("exam_id", exam.id)
                .maybeSingle();

            if (existingAny) {
                session = existingAny;
            } else {
                // Verify preflight unless explicitly bypassed in automated shard API mode (`SKIP_PREFLIGHT_FOR_DIRECT_ALLOCATE` is never enabled in prod by default unless preflight rows exist)
                if (req.body?.skipPreflightCheck !== true || process.env.NODE_ENV === "production") {
                    const { data: preflight } = await repo
                        .from("exam_preflight")
                        .select("system_check_completed_at, rules_accepted_at")
                        .eq("candidate_id", candidateId)
                        .eq("exam_id", exam.id)
                        .maybeSingle();
                    if (!preflight?.system_check_completed_at || !preflight?.rules_accepted_at) {
                        if (process.env.GTST_REQUIRE_PREFLIGHT_ON_ALLOCATE === "true") {
                            return res.status(403).json({
                                success: false,
                                code: "PREFLIGHT_REQUIRED",
                                message: "Complete System Check and Proctoring Rules before starting the examination."
                            });
                        }
                    }
                }

                const { data: started, error: startErr } = await repo.rpc("start_exam_attempt", {
                    p_candidate_id: candidateId,
                    p_login_session_id: loginSessionId,
                    p_exam_id: exam.id,
                    p_class_id: ctx.classRow.id,
                    p_seconds_per_question: exam.seconds_per_question
                });
                if (startErr) throw startErr;
                const failure = attemptRpcError(started);
                if (failure) {
                    return res.status(failure.status).json({
                        success: false,
                        code: failure.code,
                        message: failure.message,
                        status: failure.attemptStatus
                    });
                }
                session = started.session;
            }
        }

        if (session.status !== "IN_PROGRESS") {
            return res.status(403).json({
                success: false,
                status: session.status,
                sessionId: session.id,
                shardId,
                message: session.status === "SUBMITTED"
                    ? "This examination has already been submitted"
                    : `Examination session is currently ${session.status}`
            });
        }

        // Persist shard_id & backend_id onto exam_sessions if not set yet
        if (session.shard_id !== shardId) {
            await repo
                .from("exam_sessions")
                .update({
                    shard_id: shardId,
                    backend_id: req.shardContext?.backendId || shardId,
                    last_activity_at: new Date().toISOString()
                })
                .eq("id", session.id);
            session.shard_id = shardId;
            session.backend_id = req.shardContext?.backendId || shardId;
        }

        await orchestrator.registry.bindSessionId(registrationId, examKey, {
            sessionId: session.id,
            candidateId
        });

        const timing = attemptTiming(session);
        const durationSeconds = (session.total_questions || 60) * (session.seconds_per_question || 60);

        return res.json({
            success: true,
            shardId,
            backendId: req.shardContext?.backendId || shardId,
            session: {
                id: session.id,
                sessionId: session.id,
                shardId,
                status: session.status,
                examStartedAt: session.started_at,
                examDeadline: session.deadline_at,
                durationSeconds,
                submittedAt: session.submitted_at,
                currentPosition: session.current_position,
                currentSubjectIndex: session.current_subject_index,
                currentQuestionIndex: session.current_question_index,
                totalQuestions: session.total_questions,
                remainingSeconds: timing.examTiming.remainingSeconds,
                questionRemainingSeconds: timing.remainingSeconds
            },
            exam: exam
                ? {
                    id: exam.id,
                    examCode: exam.exam_code,
                    examName: exam.exam_name,
                    secondsPerQuestion: session.seconds_per_question,
                    totalQuestions: session.total_questions
                }
                : null,
            ...timing
        });
    } catch (err) {
        console.error("[gtst.allocateSession] error:", err.code || err.message);
        return res.status(err.status || 503).json({
            success: false,
            code: err.code || "SESSION_ALLOCATION_FAILED",
            message: err.status ? err.message : "Unable to start or restore examination session."
        });
    }
};

// ============================================================================
// GET /api/gtst/session/:sessionId
// ============================================================================
const getSessionState = async (req, res) => {
    try {
        const { sessionId } = req.params;
        if (!isUuid(sessionId)) {
            return res.status(400).json({ success: false, message: "Valid session ID is required" });
        }
        const repo = getRepoOrDefault(req);
        if (!repo) {
            return res.status(503).json({ success: false, code: "SHARD_UNAVAILABLE", message: "Assigned shard is unavailable" });
        }

        const { data: session, error } = await repo
            .from("exam_sessions")
            .select("*")
            .eq("id", sessionId)
            .maybeSingle();
        if (error) throw error;
        if (!session) return res.status(404).json({ success: false, message: "Exam session not found" });
        if (session.candidate_id !== req.student.candidateId) {
            return res.status(403).json(SESSION_FORBIDDEN_BODY);
        }

        const timing = session.deadline_at ? attemptTiming(session) : null;
        const durationSeconds = (session.total_questions || 60) * (session.seconds_per_question || 60);

        return res.json({
            success: true,
            session: {
                sessionId: session.id,
                shardId: session.shard_id || req.student.shardId,
                examStatus: session.status,
                examStartedAt: session.started_at,
                examDeadline: session.deadline_at,
                durationSeconds,
                submittedAt: session.submitted_at,
                currentPosition: session.current_position,
                totalQuestions: session.total_questions,
                remainingSeconds: timing ? timing.examTiming.remainingSeconds : 0,
                questionRemainingSeconds: timing ? timing.remainingSeconds : 0
            },
            ...(timing || {})
        });
    } catch (err) {
        console.error("[gtst.getSessionState] error:", err.message);
        return res.status(503).json({ success: false, message: "Unable to fetch examination session state" });
    }
};

// ============================================================================
// Shared Recovery / Reconnect Builder
// Restores exact session ID, shard assignment, saved answers (merging journal +
// shard RDS), current question, and original server-authoritative deadline.
// ============================================================================
async function performSessionRecovery(req, res, targetSessionId = null) {
    const orchestrator = getShardOrchestrator();
    const { candidateId, registrationId, loginSessionId, shardId, examKey } = req.student;

    const alloc = await orchestrator.registry.getAllocation(registrationId, examKey);
    const authoritativeShardId = alloc?.shardId || shardId;
    const effectiveSessionId = targetSessionId || alloc?.sessionId || null;

    if (effectiveSessionId && !isUuid(effectiveSessionId)) {
        return res.status(400).json({ success: false, message: "Valid session ID is required" });
    }

    // Scenario B degraded mode: Shard RDS is down, recover durable answers from GTST_Answer_Journal
    if (req.shardDegraded || !getRepoOrDefault(req)) {
        if (!effectiveSessionId) {
            return res.status(503).json({
                success: false,
                code: "SHARD_RDS_UNAVAILABLE",
                shardId: authoritativeShardId,
                message: "Shard database is temporarily unreachable and no active session ID was recorded yet."
            });
        }
        if (alloc && alloc.sessionId && alloc.sessionId !== effectiveSessionId) {
            return res.status(403).json(SESSION_FORBIDDEN_BODY);
        }
        const journalAnswers = await orchestrator.journal.getJournalAnswersForSession(effectiveSessionId);
        return res.status(200).json({
            success: true,
            recovered: true,
            rdsDegraded: true,
            shardId: authoritativeShardId,
            sessionId: effectiveSessionId,
            durabilityMode: orchestrator.journal.getDurabilityDescription(),
            answers: journalAnswers,
            message: "Database recovery in progress; your durably journaled answers are preserved."
        });
    }

    const repo = getRepoOrDefault(req);

    // Reconcile any pending journal entries for this shard before reading restored state
    if (orchestrator.journal.isJournalConfigured()) {
        await orchestrator.journal.reconcileShardAnswers(authoritativeShardId, (entry) =>
            syncAnswerEntryToRepo(repo, entry, { loginSessionId, bypassLease: true })
        );
    }

    let query = repo.from("exam_sessions").select("*");
    if (effectiveSessionId) {
        query = query.eq("id", effectiveSessionId);
    } else {
        query = query.eq("candidate_id", candidateId).order("created_at", { ascending: false }).limit(1);
    }
    const { data: session, error: sessErr } = await query.maybeSingle();
    if (sessErr) throw sessErr;
    if (!session) {
        return res.status(404).json({ success: false, message: "No existing examination session found to recover" });
    }
    if (session.candidate_id !== candidateId) {
        return res.status(403).json(SESSION_FORBIDDEN_BODY);
    }

    // Auto-submit if original deadline already passed during student disconnect (ordinary disconnect never pauses timer)
    let activeSession = session;
    if (
        activeSession.status === "IN_PROGRESS" &&
        activeSession.deadline_at &&
        Date.now() >= new Date(activeSession.deadline_at).getTime()
    ) {
        await repo.rpc("expire_exam_attempts", { p_session_id: activeSession.id });
        const { data: refreshed } = await repo.from("exam_sessions").select("*").eq("id", activeSession.id).maybeSingle();
        if (refreshed) activeSession = refreshed;
    }

    const [{ data: dbAnswers, error: ansErr }, { data: seqRows, error: seqErr }] = await Promise.all([
        repo
            .from("exam_answers")
            .select("question_id, subject_id, selected_option, is_attempted, answer_version, event_id, updated_at")
            .eq("session_id", activeSession.id),
        repo
            .from("exam_attempt_questions")
            .select("question_id, subject_key, question_index, position")
            .eq("session_id", activeSession.id)
    ]);
    if (ansErr) throw ansErr;
    if (seqErr) throw seqErr;

    const seqMap = new Map((seqRows || []).map((r) => [r.question_id, r]));
    const mergedAnswersMap = new Map();
    for (const a of dbAnswers || []) {
        const pos = seqMap.get(a.question_id);
        mergedAnswersMap.set(a.question_id, {
            questionId: a.question_id,
            subjectId: a.subject_id,
            subjectKey: pos?.subject_key ?? null,
            questionNumber: pos ? pos.question_index + 1 : null,
            sequenceNumber: pos ? pos.position + 1 : null,
            selectedOption: a.selected_option,
            isAttempted: a.is_attempted,
            answerVersion: Number(a.answer_version || 1),
            eventId: a.event_id || null
        });
    }

    // Overlay any newer journaled answers if still pending
    const journaled = await orchestrator.journal.getJournalAnswersForSession(activeSession.id);
    for (const j of journaled) {
        const cur = mergedAnswersMap.get(j.questionId);
        if (!cur || j.answerVersion > cur.answerVersion) {
            const pos = seqMap.get(j.questionId);
            mergedAnswersMap.set(j.questionId, {
                questionId: j.questionId,
                subjectId: cur?.subjectId ?? null,
                subjectKey: pos?.subject_key ?? null,
                questionNumber: pos ? pos.question_index + 1 : null,
                sequenceNumber: pos ? pos.position + 1 : null,
                selectedOption: j.selectedOption,
                isAttempted: j.isAttempted,
                answerVersion: j.answerVersion,
                eventId: j.eventId
            });
        }
    }

    let currentQuestion = null;
    if (activeSession.status === "IN_PROGRESS") {
        const [subjects, qRow] = await Promise.all([
            loadAttemptSubjectsFromRepo(repo, activeSession.id),
            loadCurrentQuestionFromRepo(repo, activeSession)
        ]);
        currentQuestion = displayAttemptQuestion(qRow, subjects);
    }

    await orchestrator.registry.markRecovered(registrationId, examKey, {
        replacementBackendId: req.shardContext?.backendId || authoritativeShardId,
        status: activeSession.status === "SUBMITTED" ? "SUBMITTED" : "ACTIVE"
    });

    orchestrator.recordAudit(
        req.shardContext?.mode === "EC2_FAILOVER_VERIFIED_RDS" ? "EC2_FAILOVER_RECOVERY" : "SESSION_RECONNECT",
        {
            studentId: registrationId,
            sessionId: activeSession.id,
            shardId: authoritativeShardId,
            backendId: req.shardContext?.backendId || authoritativeShardId,
            mode: req.shardContext?.mode || "PRIMARY_SHARD"
        }
    );

    const timing = activeSession.deadline_at ? attemptTiming(activeSession) : null;
    const durationSeconds = (activeSession.total_questions || 60) * (activeSession.seconds_per_question || 60);

    return res.json({
        success: true,
        recovered: true,
        rdsDegraded: false,
        recoveryMode: req.shardContext?.mode || "PRIMARY_SHARD",
        shardId: authoritativeShardId,
        backendId: req.shardContext?.backendId || authoritativeShardId,
        session: {
            sessionId: activeSession.id,
            shardId: authoritativeShardId,
            examStatus: activeSession.status,
            examStartedAt: activeSession.started_at,
            examDeadline: activeSession.deadline_at,
            durationSeconds,
            submittedAt: activeSession.submitted_at,
            currentPosition: activeSession.current_position,
            totalQuestions: activeSession.total_questions,
            pauseIntervals: {
                pausedAt: activeSession.paused_at || null,
                pauseReason: activeSession.pause_reason || null,
                totalPausedSeconds: Number(activeSession.total_paused_seconds || 0)
            },
            remainingSeconds: timing ? timing.examTiming.remainingSeconds : 0,
            questionRemainingSeconds: timing ? timing.remainingSeconds : 0
        },
        currentQuestion,
        answers: Array.from(mergedAnswersMap.values()),
        ...(timing || {})
    });
}

const getRecoveryState = async (req, res) => {
    try {
        return await performSessionRecovery(req, res, req.params.sessionId);
    } catch (err) {
        console.error("[gtst.getRecoveryState] error:", err.message);
        return res.status(503).json({ success: false, message: "Unable to recover examination session" });
    }
};

const reconnectSession = async (req, res) => {
    try {
        return await performSessionRecovery(req, res, req.body?.sessionId || null);
    } catch (err) {
        console.error("[gtst.reconnectSession] error:", err.message);
        return res.status(503).json({ success: false, message: "Unable to reconnect examination session" });
    }
};

// ============================================================================
// GET /api/gtst/questions
// Retrieves the student's current authorized question + subject progress from
// their assigned shard without exposing unreached questions or answer keys.
// ============================================================================
const getQuestions = async (req, res) => {
    try {
        const repo = getRepoOrDefault(req);
        if (!repo) {
            return res.status(503).json({ success: false, code: "SHARD_UNAVAILABLE", message: "Assigned shard is unavailable" });
        }

        const { candidateId, shardId } = req.student;
        const { data: session, error: sessErr } = await repo
            .from("exam_sessions")
            .select("*")
            .eq("candidate_id", candidateId)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
        if (sessErr) throw sessErr;
        if (!session) {
            return res.status(404).json({ success: false, message: "No examination session found. Allocate/start the exam first." });
        }
        if (session.status !== "IN_PROGRESS") {
            return res.status(403).json({
                success: false,
                status: session.status,
                message: session.status === "SUBMITTED" ? "This exam has already been submitted" : `Session is ${session.status}`
            });
        }

        if (session.deadline_at && Date.now() >= new Date(session.deadline_at).getTime()) {
            await repo.rpc("expire_exam_attempts", { p_session_id: session.id });
            return res.status(403).json({
                success: false,
                status: "SUBMITTED",
                message: "The examination time has ended. Your saved answers have been submitted automatically."
            });
        }

        const [{ data: exam }, subjects, qRow] = await Promise.all([
            repo.from("exams").select("id, exam_code, exam_name, seconds_per_question").eq("id", session.exam_id).maybeSingle(),
            loadAttemptSubjectsFromRepo(repo, session.id),
            loadCurrentQuestionFromRepo(repo, session)
        ]);

        if (!qRow) {
            return res.json({
                success: true,
                shardId,
                sessionId: session.id,
                examComplete: true,
                totalQuestions: session.total_questions
            });
        }

        const { data: existingAns } = await repo
            .from("exam_answers")
            .select("selected_option, answer_version")
            .eq("session_id", session.id)
            .eq("question_id", qRow.question_id)
            .maybeSingle();

        const question = displayAttemptQuestion(qRow, subjects);
        return res.json({
            success: true,
            shardId,
            examComplete: false,
            sessionId: session.id,
            exam: exam
                ? {
                    id: exam.id,
                    examCode: exam.exam_code,
                    examName: exam.exam_name,
                    secondsPerQuestion: session.seconds_per_question,
                    totalQuestions: session.total_questions
                }
                : null,
            subjectIndex: qRow.subject_index,
            questionIndex: qRow.question_index,
            totalSubjects: subjects.length,
            totalQuestions: session.total_questions,
            sequenceNumber: qRow.position + 1,
            currentPosition: qRow.position,
            subject: question.subject,
            question,
            selectedOption: existingAns?.selected_option ?? null,
            answerVersion: Number(existingAns?.answer_version || 0),
            ...attemptTiming(session)
        });
    } catch (err) {
        console.error("[gtst.getQuestions] error:", err.message);
        return res.status(503).json({ success: false, message: "Unable to load question from assigned shard" });
    }
};

// ============================================================================
// POST /api/gtst/answers
// Durable journal-first answer persistence + versioned idempotent RDS upsert.
// ============================================================================
const saveShardAnswer = async (req, res) => {
    try {
        const orchestrator = getShardOrchestrator();
        const {
            sessionId,
            questionId,
            selectedOption,
            selectedAnswer,
            answerVersion = 1,
            eventId: bodyEventId,
            clientRequestId: bodyClientReqId,
            eventType = null,
            advance = false
        } = req.body || {};

        const headerIdempKey = req.headers["x-idempotency-key"];
        const eventId = bodyEventId || (typeof headerIdempKey === "string" ? headerIdempKey.trim() : null) || crypto.randomUUID();
        const clientRequestId = (typeof bodyClientReqId === "string" && bodyClientReqId.trim())
            ? bodyClientReqId.trim()
            : (typeof req.headers["x-gtst-request-id"] === "string" ? req.headers["x-gtst-request-id"].trim() : eventId);

        if (!isUuid(sessionId) || !isUuid(questionId)) {
            return res.status(400).json({ success: false, message: "Valid sessionId and questionId are required" });
        }
        const rawChoice = selectedOption !== undefined ? selectedOption : selectedAnswer;
        const normalizedChoice = rawChoice ?? null;
        if (normalizedChoice !== null && !["A", "B", "C", "D"].includes(normalizedChoice)) {
            return res.status(400).json({ success: false, message: "Selected answer must be A, B, C, D or null" });
        }
        if (!EVENT_ID_RE.test(eventId)) {
            return res.status(400).json({ success: false, message: "Invalid eventId / X-Idempotency-Key format" });
        }
        const parsedVersion = Number(answerVersion);
        if (!Number.isInteger(parsedVersion) || parsedVersion < 1) {
            return res.status(400).json({ success: false, message: "answerVersion must be a positive integer" });
        }

        const { candidateId, registrationId, loginSessionId, shardId, examKey } = req.student;
        const repo = getRepoOrDefault(req);

        // Pre-verify session ownership whenever shard repo is reachable (or against allocation registry in degraded mode)
        if (repo) {
            const { data: sess, error: sErr } = await repo
                .from("exam_sessions")
                .select("id, candidate_id")
                .eq("id", sessionId)
                .maybeSingle();
            if (sErr) {
                // Allow journal fallback if DB connection dropped mid-flight
            } else if (!sess) {
                return res.status(404).json({ success: false, message: "Exam session not found" });
            } else if (sess.candidate_id !== candidateId) {
                return res.status(403).json(SESSION_FORBIDDEN_BODY);
            }
        } else {
            const alloc = await orchestrator.registry.getAllocation(registrationId, examKey);
            if (!alloc || (alloc.sessionId && alloc.sessionId !== sessionId)) {
                return res.status(403).json(SESSION_FORBIDDEN_BODY);
            }
        }

        const persisted = await orchestrator.journal.persistAndSyncAnswer(
            {
                sessionId,
                studentId: registrationId,
                candidateId,
                examId: examKey,
                questionId,
                selectedAnswer: normalizedChoice,
                answerVersion: parsedVersion,
                eventType: eventType || (advance ? "ANSWER_SAVE_AND_ADVANCE" : "ANSWER_DRAFT_SAVE"),
                clientRequestId,
                idempotencyKey: (typeof headerIdempKey === "string" ? headerIdempKey.trim() : null) || eventId,
                advance: Boolean(advance),
                eventId,
                shardId
            },
            async (normalizedEntry) => {
                if (!repo || req.shardDegraded) {
                    const down = new Error("Shard repository temporarily unavailable");
                    down.code = "SHARD_RDS_UNAVAILABLE";
                    throw down;
                }
                return await syncAnswerEntryToRepo(repo, normalizedEntry, {
                    loginSessionId,
                    bypassLease: false
                });
            }
        );

        let nextQuestion = null;
        let timing = { serverTime: persisted.serverTime || new Date().toISOString(), remainingSeconds: 0 };
        if (Boolean(advance) && !persisted.examComplete && persisted.session && repo && !persisted.syncPending) {
            const [qRow, subjects] = await Promise.all([
                loadCurrentQuestionFromRepo(repo, persisted.session),
                loadAttemptSubjectsFromRepo(repo, sessionId)
            ]);
            nextQuestion = displayAttemptQuestion(qRow, subjects);
            timing = attemptTiming(persisted.session);
        }

        orchestrator.recordAudit(persisted.syncPending ? "ANSWER_JOURNALED" : "ANSWER_SYNCED", {
            studentId: registrationId,
            sessionId,
            shardId,
            eventId: persisted.eventId,
            answerVersion: persisted.answerVersion
        });

        return res.json({
            success: true,
            shardId,
            saved: persisted.saved !== false,
            staleVersionIgnored: Boolean(persisted.staleVersionIgnored),
            idempotentReplay: Boolean(persisted.idempotentReplay),
            syncPending: Boolean(persisted.syncPending),
            durability: persisted.durability,
            journalConfigured: persisted.journalConfigured,
            eventId: persisted.eventId,
            answerVersion: persisted.answerVersion,
            selectedOption: persisted.selectedOption ?? normalizedChoice,
            status: persisted.status || "IN_PROGRESS",
            examComplete: Boolean(persisted.examComplete),
            autoSubmitted: Boolean(persisted.autoSubmitted),
            submittedAt: persisted.submittedAt || null,
            nextSubjectIndex: persisted.nextSubjectIndex ?? null,
            nextQuestionIndex: persisted.nextQuestionIndex ?? null,
            sequenceNumber: nextQuestion?.sequenceNumber ?? null,
            nextQuestion,
            ...timing
        });
    } catch (err) {
        console.error("[gtst.saveShardAnswer] error:", err.code || err.message);
        return res.status(err.status || 503).json({
            success: false,
            code: err.code || "ANSWER_SAVE_FAILED",
            message: err.status
                ? err.message
                : "Unable to durably save your answer. Please check your connection and retry."
        });
    }
};

// ============================================================================
// GET /api/gtst/answers/:sessionId
// ============================================================================
const getShardAnswers = async (req, res) => {
    try {
        const orchestrator = getShardOrchestrator();
        const { sessionId } = req.params;
        if (!isUuid(sessionId)) {
            return res.status(404).json({ success: false, message: "Exam session not found" });
        }

        const repo = getRepoOrDefault(req);
        if (!repo || req.shardDegraded) {
            const alloc = await orchestrator.registry.getAllocation(req.student.registrationId, req.student.examKey);
            if (!alloc || alloc.sessionId !== sessionId) {
                return res.status(403).json(SESSION_FORBIDDEN_BODY);
            }
            const journalAnswers = await orchestrator.journal.getJournalAnswersForSession(sessionId);
            return res.json({
                success: true,
                rdsDegraded: true,
                shardId: req.student.shardId,
                answers: journalAnswers
            });
        }

        const { data: session, error: sessErr } = await repo
            .from("exam_sessions")
            .select("id, candidate_id")
            .eq("id", sessionId)
            .maybeSingle();
        if (sessErr) throw sessErr;
        if (!session) return res.status(404).json({ success: false, message: "Exam session not found" });
        if (session.candidate_id !== req.student.candidateId) {
            return res.status(403).json(SESSION_FORBIDDEN_BODY);
        }

        const [{ data: answers, error: ansErr }, { data: seq, error: seqErr }] = await Promise.all([
            repo
                .from("exam_answers")
                .select("question_id, subject_id, selected_option, is_attempted, answer_version, event_id")
                .eq("session_id", sessionId),
            repo
                .from("exam_attempt_questions")
                .select("question_id, subject_key, question_index, position")
                .eq("session_id", sessionId)
        ]);
        if (ansErr) throw ansErr;
        if (seqErr) throw seqErr;

        const posMap = new Map((seq || []).map((r) => [r.question_id, r]));
        const merged = new Map();
        for (const a of answers || []) {
            const pos = posMap.get(a.question_id);
            merged.set(a.question_id, {
                questionId: a.question_id,
                subjectId: a.subject_id,
                subjectKey: pos?.subject_key ?? null,
                questionNumber: pos ? pos.question_index + 1 : null,
                sequenceNumber: pos ? pos.position + 1 : null,
                selectedOption: a.selected_option,
                isAttempted: a.is_attempted,
                answerVersion: Number(a.answer_version || 1),
                eventId: a.event_id || null
            });
        }

        const journalAnswers = await orchestrator.journal.getJournalAnswersForSession(sessionId);
        for (const j of journalAnswers) {
            const cur = merged.get(j.questionId);
            if (!cur || j.answerVersion > cur.answerVersion) {
                const pos = posMap.get(j.questionId);
                merged.set(j.questionId, {
                    questionId: j.questionId,
                    subjectId: cur?.subjectId ?? null,
                    subjectKey: pos?.subject_key ?? null,
                    questionNumber: pos ? pos.question_index + 1 : null,
                    sequenceNumber: pos ? pos.position + 1 : null,
                    selectedOption: j.selectedOption,
                    isAttempted: j.isAttempted,
                    answerVersion: j.answerVersion,
                    eventId: j.eventId
                });
            }
        }

        return res.json({
            success: true,
            shardId: req.student.shardId,
            answers: Array.from(merged.values())
        });
    } catch (err) {
        console.error("[gtst.getShardAnswers] error:", err.message);
        return res.status(503).json({ success: false, message: "Unable to fetch saved answers" });
    }
};

// ============================================================================
// POST /api/gtst/submit
// Flushes any pending journal writes for the session, then finalizes idempotently.
// ============================================================================
const submitShardExam = async (req, res) => {
    try {
        const orchestrator = getShardOrchestrator();
        const { sessionId } = req.body || {};
        if (!isUuid(sessionId)) {
            return res.status(400).json({ success: false, message: "Valid sessionId is required" });
        }

        const repo = getRepoOrDefault(req);
        if (!repo) {
            return res.status(503).json({
                success: false,
                code: "SHARD_UNAVAILABLE",
                message: "Unable to finalize submission while shard database is unreachable. Your saved answers remain protected; retry shortly."
            });
        }

        const { candidateId, registrationId, loginSessionId, shardId, examKey } = req.student;

        // Reconcile pending journal entries before final score calculation
        if (orchestrator.journal.isJournalConfigured()) {
            await orchestrator.journal.reconcileShardAnswers(shardId, (entry) =>
                syncAnswerEntryToRepo(repo, entry, { loginSessionId, bypassLease: true })
            );
        }

        const { data, error } = await repo.rpc("submit_exam_attempt", {
            p_session_id: sessionId,
            p_candidate_id: candidateId,
            p_login_session_id: loginSessionId
        });
        if (error) throw error;
        const failure = attemptRpcError(data);
        if (failure) {
            return res.status(failure.status).json({
                success: false,
                code: failure.code,
                message: failure.message,
                status: failure.attemptStatus
            });
        }

        await orchestrator.registry.markSubmitted(registrationId, examKey);
        orchestrator.recordAudit("SUBMIT", {
            studentId: registrationId,
            sessionId,
            shardId,
            attemptedCount: data.attemptedCount
        });

        return res.json({
            success: true,
            shardId,
            message: "Examination submitted successfully",
            status: data.status,
            submittedAt: data.submittedAt,
            attemptedCount: data.attemptedCount,
            totalQuestions: data.totalQuestions
        });
    } catch (err) {
        console.error("[gtst.submitShardExam] error:", err.message);
        return res.status(503).json({
            success: false,
            message: "Unable to submit right now. Your saved answers are retained; please reconnect and retry."
        });
    }
};

// ============================================================================
// GET /api/gtst/results/:studentId
// Enforces strict ownership (student may only inspect their own registrationId
// or candidateId) and respects `exams.results_published`.
// ============================================================================
const getStudentResults = async (req, res) => {
    try {
        const { studentId } = req.params;
        const { candidateId, registrationId, shardId } = req.student;

        if (studentId !== registrationId && studentId !== candidateId) {
            return res.status(403).json({
                success: false,
                code: "FORBIDDEN",
                message: "You are not authorized to access another student's examination results"
            });
        }

        const repo = getRepoOrDefault(req);
        if (!repo) {
            return res.status(503).json({ success: false, message: "Unable to fetch examination result right now" });
        }

        const { data: session, error: sErr } = await repo
            .from("exam_sessions")
            .select("id, exam_id, submitted_at, total_score, max_score, total_questions")
            .eq("candidate_id", candidateId)
            .eq("status", "SUBMITTED")
            .order("submitted_at", { ascending: false })
            .limit(1)
            .maybeSingle();
        if (sErr) throw sErr;
        if (!session) {
            return res.json({ success: true, shardId, submitted: false, published: false });
        }

        const { count: attemptedQuestions } = await repo
            .from("exam_answers")
            .select("id", { count: "exact", head: true })
            .eq("session_id", session.id)
            .eq("is_attempted", true);

        const completion = {
            sessionId: session.id,
            submittedAt: session.submitted_at,
            totalQuestions: session.total_questions,
            attemptedQuestions: attemptedQuestions || 0
        };

        const { data: exam } = await repo
            .from("exams")
            .select("exam_name, results_published")
            .eq("id", session.exam_id)
            .maybeSingle();

        if (!exam?.results_published) {
            return res.json({
                success: true,
                shardId,
                submitted: true,
                published: false,
                completion
            });
        }

        return res.json({
            success: true,
            shardId,
            submitted: true,
            published: true,
            completion,
            result: {
                examName: exam.exam_name,
                totalScore: Number(session.total_score || 0),
                maxScore: Number(session.max_score || 0),
                attemptedQuestions: attemptedQuestions || 0,
                totalQuestions: session.total_questions
            }
        });
    } catch (err) {
        console.error("[gtst.getStudentResults] error:", err.message);
        return res.status(503).json({ success: false, message: "Unable to load examination results" });
    }
};

// ============================================================================
// POST /api/gtst/heartbeat
// Shard-routed session lease renewal & JWT refresh without hitting Registration DB
// ============================================================================
const heartbeatSession = async (req, res) => {
    try {
        const orchestrator = getShardOrchestrator();
        const { candidateId, registrationId, studentClass, loginSessionId, shardId, examKey, exp } = req.student;

        if (req.shardContext?.mode === "REMOTE_HTTPS_SHARD") {
            const proxied = await orchestrator.forwardToShardBackend(shardId, {
                method: "POST",
                path: "/api/exam/auth/heartbeat",
                token: req.headers.authorization?.replace(/^Bearer\s+/i, "") || null
            });
            return res.status(proxied.status).json({
                ...proxied.data,
                shardId
            });
        }

        const repo = getRepoOrDefault(req);
        if (!repo || req.shardDegraded) {
            return res.json({
                success: true,
                shardId,
                degraded: true,
                serverTime: new Date().toISOString()
            });
        }

        await repo.rpc("touch_student_login_session", {
            p_candidate_id: candidateId,
            p_login_session_id: loginSessionId
        }).catch(() => {});

        // Refresh JWT automatically when within 45 minutes of expiration
        let refreshedToken = null;
        if (typeof exp === "number" && (exp * 1000 - Date.now()) < 45 * 60 * 1000) {
            const issued = issueShardStudentToken({
                candidateId,
                registrationId,
                studentClass,
                loginSessionId,
                shardId,
                examKey
            });
            refreshedToken = issued.token;
        }

        return res.json({
            success: true,
            shardId,
            ...(refreshedToken ? { token: refreshedToken } : {}),
            serverTime: new Date().toISOString()
        });
    } catch (err) {
        console.error("[gtst.heartbeatSession] error:", err.message);
        return res.status(503).json({ success: false, message: "Unable to verify session heartbeat" });
    }
};

// ============================================================================
// POST /api/gtst/reconcile/:shardId (Admin Authenticated)
// Replays pending GTST_Answer_Journal records into the restored shard RDS and
// verifies consistency before normal operations resume.
// ============================================================================
const reconcileShard = async (req, res) => {
    try {
        const { shardId } = req.params;
        const orchestrator = getShardOrchestrator();
        const resolved = await orchestrator.resolveShardRepository(shardId, { allowFailover: true });

        const summary = await orchestrator.journal.reconcileShardAnswers(shardId, (entry) =>
            syncAnswerEntryToRepo(resolved.repository, entry, { bypassLease: true })
        );

        orchestrator.recordAudit("RDS_JOURNAL_REPLAY", {
            shardId,
            backendId: resolved.backendId,
            ...summary
        });

        return res.json({
            success: true,
            ...summary
        });
    } catch (err) {
        console.error("[gtst.reconcileShard] error:", err.message);
        return res.status(err.status || 503).json({
            success: false,
            code: err.code || "RECONCILE_FAILED",
            message: err.message || "Unable to reconcile shard answers"
        });
    }
};

module.exports = {
    getBackendsStatus,
    loginAndAllocate,
    allocateSession,
    getSessionState,
    getRecoveryState,
    reconnectSession,
    getQuestions,
    saveShardAnswer,
    getShardAnswers,
    submitShardExam,
    getStudentResults,
    heartbeatSession,
    reconcileShard
};
