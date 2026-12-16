const supabase = require("../config/examSupabase");
const { logAdminAction } = require("../utils/auditLog");
const { isUuid } = require("../utils/validation");
const { attemptTiming } = require("./_examShared");
const { emitToStudent, emitToExamAdmins } = require("../realtime/socketServer");
const {
    DEFAULT_EVENT_WEIGHTS,
    getEffectivePolicy
} = require("../services/riskScoring.service");

const VALID_ALERT_STATUSES = new Set(["OPEN", "ACKNOWLEDGED", "RESOLVED"]);
const VALID_SEVERITIES = new Set(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);

function cleanReason(raw, fallback = "") {
    if (typeof raw !== "string") return fallback;
    return raw.trim().slice(0, 500);
}

async function resolveTargetSession(sessionId) {
    const { data: session, error } = await supabase
        .from("exam_sessions")
        .select("*, exam_candidates(id, registration_id, full_name, student_class)")
        .eq("id", sessionId)
        .maybeSingle();
    if (error) throw error;
    return session || null;
}

async function closeActiveScreenShareOnEnd(session, reason) {
    try {
        const nowIso = new Date().toISOString();
        const { data: liveSess } = await supabase
            .from("live_proctoring_sessions")
            .select("id, screen_share_status")
            .eq("candidate_id", session.candidate_id)
            .eq("exam_id", session.exam_id)
            .maybeSingle();
        if (liveSess && ["ACTIVE", "INTERRUPTED"].includes(liveSess.screen_share_status)) {
            await supabase
                .from("live_proctoring_sessions")
                .update({
                    screen_share_status: "STOPPED",
                    screen_share_ended_at: nowIso,
                    updated_at: nowIso
                })
                .eq("id", liveSess.id);
            await supabase
                .from("proctoring_screen_share_sessions")
                .update({
                    stream_status: "STOPPED",
                    stopped_at: nowIso,
                    stop_reason: reason ? String(reason).slice(0, 120) : "admin_action",
                    updated_at: nowIso
                })
                .eq("live_session_id", liveSess.id)
                .in("stream_status", ["ACTIVE", "INTERRUPTED"]);
        }
    } catch {
        // Optional tables if 024/025 not yet applied
    }
}

async function insertProctoringAction({
    session,
    adminId,
    actionType,
    reason,
    previousStatus,
    resultingStatus,
    metadata = null
}) {
    const { data, error } = await supabase
        .from("proctoring_actions")
        .insert({
            exam_id: session.exam_id,
            candidate_id: session.candidate_id,
            exam_session_id: session.id,
            admin_id: adminId,
            action_type: actionType,
            reason,
            risk_score_at_action: session.risk_score || 0,
            previous_status: previousStatus,
            resulting_status: resultingStatus,
            metadata
        })
        .select("*")
        .single();
    if (error) throw error;
    return data;
}

const warnStudentSession = async (req, res) => {
    try {
        const { sessionId } = req.params;
        const message = cleanReason(req.body?.message);
        const reason = cleanReason(req.body?.reason, message);
        if (message.length < 2) {
            return res.status(400).json({ success: false, message: "A warning message (min 2 characters) is required" });
        }

        const session = await resolveTargetSession(sessionId);
        if (!session) return res.status(404).json({ success: false, message: "Exam session not found" });
        if (!["IN_PROGRESS", "PAUSED"].includes(session.status)) {
            return res.status(409).json({
                success: false,
                code: "INVALID_STATUS",
                status: session.status,
                message: `Cannot warn candidate while exam status is ${session.status}`
            });
        }

        const action = await insertProctoringAction({
            session,
            adminId: req.admin.id,
            actionType: "WARN",
            reason,
            previousStatus: session.status,
            resultingStatus: session.status,
            metadata: { message }
        });

        try {
            await supabase.from("exam_events").insert({
                session_id: session.id,
                event_type: "ADMIN_WARNING",
                event_message: message,
                is_violation: false,
                metadata: { adminId: req.admin.id, adminName: req.admin.name || req.admin.email, actionId: action.id }
            });
        } catch {
            // Non-blocking if column difference
        }

        await logAdminAction(req.admin.id, "PROCTORING_WARN", "exam_session", session.id, {
            candidateId: session.candidate_id,
            examId: session.exam_id,
            message
        });

        const socketPayload = {
            actionId: action.id,
            sessionId: session.id,
            examId: session.exam_id,
            candidateId: session.candidate_id,
            message,
            issuedBy: req.admin.name || req.admin.email || "Administrator",
            issuedAt: action.created_at || new Date().toISOString()
        };
        emitToStudent(session.candidate_id, "exam:warn", socketPayload);
        emitToExamAdmins(session.exam_id, "proctoring:action", { actionType: "WARN", ...socketPayload });

        return res.status(201).json({ success: true, action });
    } catch (error) {
        console.error("[warnStudentSession] error:", error);
        return res.status(500).json({ success: false, message: "Unable to issue warning" });
    }
};

const pauseStudentSession = async (req, res) => {
    try {
        const { sessionId } = req.params;
        const reason = cleanReason(req.body?.reason);
        if (reason.length < 3) {
            return res.status(400).json({ success: false, message: "A reason (min 3 characters) is required to pause an examination" });
        }

        const session = await resolveTargetSession(sessionId);
        if (!session) return res.status(404).json({ success: false, message: "Exam session not found" });

        const { data: rpcRes, error: rpcErr } = await supabase.rpc("admin_pause_exam_session", {
            p_session_id: sessionId,
            p_admin_id: req.admin.id,
            p_reason: reason
        });
        if (rpcErr) throw rpcErr;
        if (rpcRes?.code === "NOT_FOUND") return res.status(404).json({ success: false, message: "Exam session not found" });
        if (rpcRes?.code === "INVALID_STATUS") {
            return res.status(409).json({
                success: false,
                code: "INVALID_STATUS",
                status: rpcRes.status,
                message: `Cannot pause session from status ${rpcRes.status}`
            });
        }

        const updatedSession = rpcRes.session || { ...session, status: "PAUSED" };
        const action = await insertProctoringAction({
            session: updatedSession,
            adminId: req.admin.id,
            actionType: "PAUSE",
            reason,
            previousStatus: rpcRes.previousStatus || session.status,
            resultingStatus: "PAUSED"
        });

        await logAdminAction(req.admin.id, "STATUS_CHANGE", "exam_session", sessionId, {
            action: "PAUSE",
            reason,
            candidateId: session.candidate_id,
            examId: session.exam_id
        });

        const payload = {
            actionId: action.id,
            sessionId: session.id,
            examId: session.exam_id,
            candidateId: session.candidate_id,
            status: "PAUSED",
            reason,
            pausedAt: updatedSession.paused_at,
            pausedBy: req.admin.name || req.admin.email || "Administrator"
        };
        emitToStudent(session.candidate_id, "exam:paused", payload);
        emitToExamAdmins(session.exam_id, "proctoring:action", { actionType: "PAUSE", ...payload });

        return res.json({ success: true, session: updatedSession, action });
    } catch (error) {
        console.error("[pauseStudentSession] error:", error);
        return res.status(500).json({ success: false, message: "Unable to pause examination" });
    }
};

const resumeStudentSession = async (req, res) => {
    try {
        const { sessionId } = req.params;
        const reason = cleanReason(req.body?.reason, "Resumed by administrator");

        const session = await resolveTargetSession(sessionId);
        if (!session) return res.status(404).json({ success: false, message: "Exam session not found" });

        const { data: rpcRes, error: rpcErr } = await supabase.rpc("admin_resume_exam_session", {
            p_session_id: sessionId,
            p_admin_id: req.admin.id,
            p_reason: reason
        });
        if (rpcErr) throw rpcErr;
        if (rpcRes?.code === "NOT_FOUND") return res.status(404).json({ success: false, message: "Exam session not found" });
        if (rpcRes?.code === "INVALID_STATUS") {
            return res.status(409).json({
                success: false,
                code: "INVALID_STATUS",
                status: rpcRes.status,
                message: `Cannot resume session from status ${rpcRes.status}`
            });
        }

        const updatedSession = rpcRes.session;
        const action = await insertProctoringAction({
            session: updatedSession,
            adminId: req.admin.id,
            actionType: "RESUME",
            reason,
            previousStatus: "PAUSED",
            resultingStatus: "IN_PROGRESS",
            metadata: { pausedSecondsAdded: rpcRes.pausedSecondsAdded || 0 }
        });

        await logAdminAction(req.admin.id, "STATUS_CHANGE", "exam_session", sessionId, {
            action: "RESUME",
            reason,
            pausedSecondsAdded: rpcRes.pausedSecondsAdded || 0,
            candidateId: session.candidate_id,
            examId: session.exam_id
        });

        const timing = attemptTiming(updatedSession);
        const payload = {
            actionId: action.id,
            sessionId: session.id,
            examId: session.exam_id,
            candidateId: session.candidate_id,
            status: "IN_PROGRESS",
            reason,
            pausedSecondsAdded: rpcRes.pausedSecondsAdded || 0,
            resumedBy: req.admin.name || req.admin.email || "Administrator",
            ...timing
        };
        emitToStudent(session.candidate_id, "exam:resumed", payload);
        emitToExamAdmins(session.exam_id, "proctoring:action", { actionType: "RESUME", ...payload });

        return res.json({ success: true, session: updatedSession, pausedSecondsAdded: rpcRes.pausedSecondsAdded || 0, timing, action });
    } catch (error) {
        console.error("[resumeStudentSession] error:", error);
        return res.status(500).json({ success: false, message: "Unable to resume examination" });
    }
};

const forceSubmitStudentSession = async (req, res) => {
    try {
        const { sessionId } = req.params;
        const reason = cleanReason(req.body?.reason);
        if (reason.length < 3) {
            return res.status(400).json({ success: false, message: "A reason (min 3 characters) is required to force-submit an examination" });
        }

        const session = await resolveTargetSession(sessionId);
        if (!session) return res.status(404).json({ success: false, message: "Exam session not found" });

        const { data: rpcRes, error: rpcErr } = await supabase.rpc("admin_force_submit_exam_session", {
            p_session_id: sessionId,
            p_admin_id: req.admin.id,
            p_reason: reason
        });
        if (rpcErr) throw rpcErr;
        if (rpcRes?.code === "NOT_FOUND") return res.status(404).json({ success: false, message: "Exam session not found" });
        if (rpcRes?.code === "INVALID_STATUS" || rpcRes?.code === "NOT_IN_PROGRESS") {
            return res.status(409).json({
                success: false,
                code: rpcRes.code,
                status: rpcRes.status,
                message: `Cannot force-submit session from status ${rpcRes.status || session.status}`
            });
        }

        const updatedSession = rpcRes.session;
        await closeActiveScreenShareOnEnd(session, "admin_force_submitted");

        const action = await insertProctoringAction({
            session: updatedSession,
            adminId: req.admin.id,
            actionType: "FORCE_SUBMIT",
            reason,
            previousStatus: rpcRes.previousStatus || session.status,
            resultingStatus: "SUBMITTED",
            metadata: { finalize: rpcRes.finalize || null }
        });

        await logAdminAction(req.admin.id, "STATUS_CHANGE", "exam_session", sessionId, {
            action: "FORCE_SUBMIT",
            reason,
            candidateId: session.candidate_id,
            examId: session.exam_id
        });

        const payload = {
            actionId: action.id,
            sessionId: session.id,
            examId: session.exam_id,
            candidateId: session.candidate_id,
            status: "SUBMITTED",
            reason,
            submittedAt: updatedSession.submitted_at,
            forcedBy: req.admin.name || req.admin.email || "Administrator"
        };
        emitToStudent(session.candidate_id, "exam:force_submitted", payload);
        emitToExamAdmins(session.exam_id, "proctoring:action", { actionType: "FORCE_SUBMIT", ...payload });

        return res.json({ success: true, session: updatedSession, finalize: rpcRes.finalize, action });
    } catch (error) {
        console.error("[forceSubmitStudentSession] error:", error);
        return res.status(500).json({ success: false, message: "Unable to force-submit examination" });
    }
};

const terminateStudentSession = async (req, res) => {
    try {
        const { sessionId } = req.params;
        const reason = cleanReason(req.body?.reason);
        if (reason.length < 3) {
            return res.status(400).json({ success: false, message: "A reason (min 3 characters) is required to terminate an examination" });
        }

        const session = await resolveTargetSession(sessionId);
        if (!session) return res.status(404).json({ success: false, message: "Exam session not found" });

        const { data: rpcRes, error: rpcErr } = await supabase.rpc("admin_terminate_exam_session", {
            p_session_id: sessionId,
            p_admin_id: req.admin.id,
            p_reason: reason
        });
        if (rpcErr) throw rpcErr;
        if (rpcRes?.code === "NOT_FOUND") return res.status(404).json({ success: false, message: "Exam session not found" });
        if (rpcRes?.code === "INVALID_STATUS") {
            return res.status(409).json({
                success: false,
                code: "INVALID_STATUS",
                status: rpcRes.status,
                message: `Cannot terminate session from status ${rpcRes.status}`
            });
        }

        const updatedSession = rpcRes.session;
        await closeActiveScreenShareOnEnd(session, "admin_terminated");

        const action = await insertProctoringAction({
            session: updatedSession,
            adminId: req.admin.id,
            actionType: "TERMINATE",
            reason,
            previousStatus: rpcRes.previousStatus || session.status,
            resultingStatus: "TERMINATED"
        });

        await logAdminAction(req.admin.id, "STATUS_CHANGE", "exam_session", sessionId, {
            action: "TERMINATE",
            reason,
            candidateId: session.candidate_id,
            examId: session.exam_id
        });

        const payload = {
            actionId: action.id,
            sessionId: session.id,
            examId: session.exam_id,
            candidateId: session.candidate_id,
            status: "TERMINATED",
            reason,
            terminatedAt: updatedSession.terminated_at,
            terminatedBy: req.admin.name || req.admin.email || "Administrator"
        };
        emitToStudent(session.candidate_id, "exam:terminated", payload);
        emitToExamAdmins(session.exam_id, "proctoring:action", { actionType: "TERMINATE", ...payload });

        return res.json({ success: true, session: updatedSession, action });
    } catch (error) {
        console.error("[terminateStudentSession] error:", error);
        return res.status(500).json({ success: false, message: "Unable to terminate examination" });
    }
};

const getProctoringPolicy = async (req, res) => {
    try {
        const examId = req.query.examId && isUuid(String(req.query.examId)) ? String(req.query.examId) : null;
        const policy = await getEffectivePolicy(examId);
        return res.json({ success: true, policy });
    } catch (error) {
        console.error("[getProctoringPolicy] error:", error);
        return res.status(500).json({ success: false, message: "Unable to load proctoring policy" });
    }
};

const updateProctoringPolicy = async (req, res) => {
    try {
        const { examId = null, eventWeights = {}, warnThreshold, highRiskThreshold, criticalThreshold, autoAlertEnabled } = req.body || {};
        if (examId !== null && examId !== "" && !isUuid(String(examId))) {
            return res.status(400).json({ success: false, message: "Invalid examId" });
        }
        const targetExamId = examId ? String(examId) : null;

        const cleanWarn = Math.round(Number(warnThreshold ?? 30));
        const cleanHigh = Math.round(Number(highRiskThreshold ?? 60));
        const cleanCritical = Math.round(Number(criticalThreshold ?? 100));
        if (!Number.isFinite(cleanWarn) || cleanWarn < 1 || cleanHigh < cleanWarn || cleanCritical < cleanHigh) {
            return res.status(400).json({
                success: false,
                message: "Thresholds must satisfy 1 <= warnThreshold <= highRiskThreshold <= criticalThreshold"
            });
        }

        const sanitizedWeights = { ...DEFAULT_EVENT_WEIGHTS };
        if (eventWeights && typeof eventWeights === "object" && !Array.isArray(eventWeights)) {
            for (const [k, v] of Object.entries(eventWeights)) {
                const n = Number(v);
                if (!Number.isFinite(n) || n < 0 || n > 50) {
                    return res.status(400).json({
                        success: false,
                        message: `Weight for ${k} must be between 0 and 50 so a single event cannot auto-disqualify`
                    });
                }
                sanitizedWeights[k] = Math.round(n);
            }
        }

        const nowIso = new Date().toISOString();
        let existingQuery = supabase.from("proctoring_policies").select("id");
        existingQuery = targetExamId ? existingQuery.eq("exam_id", targetExamId) : existingQuery.is("exam_id", null);
        const { data: existing } = await existingQuery.maybeSingle();

        const payload = {
            exam_id: targetExamId,
            event_weights: sanitizedWeights,
            warn_threshold: cleanWarn,
            high_risk_threshold: cleanHigh,
            critical_threshold: cleanCritical,
            auto_alert_enabled: autoAlertEnabled !== false,
            auto_disqualify: false,
            updated_by: req.admin.id,
            updated_at: nowIso
        };

        let saved;
        if (existing?.id) {
            const { data, error } = await supabase
                .from("proctoring_policies")
                .update(payload)
                .eq("id", existing.id)
                .select("*")
                .single();
            if (error) throw error;
            saved = data;
        } else {
            const { data, error } = await supabase
                .from("proctoring_policies")
                .insert({ ...payload, created_at: nowIso })
                .select("*")
                .single();
            if (error) throw error;
            saved = data;
        }

        await logAdminAction(req.admin.id, "UPDATE", "proctoring_policy", saved.id, {
            examId: targetExamId,
            warnThreshold: cleanWarn,
            highRiskThreshold: cleanHigh,
            criticalThreshold: cleanCritical
        });

        const policy = await getEffectivePolicy(targetExamId);
        return res.json({ success: true, policy });
    } catch (error) {
        console.error("[updateProctoringPolicy] error:", error);
        return res.status(500).json({ success: false, message: "Unable to save proctoring policy" });
    }
};

const listProctoringAlerts = async (req, res) => {
    try {
        const examId = req.query.examId && isUuid(String(req.query.examId)) ? String(req.query.examId) : null;
        const status = req.query.status && VALID_ALERT_STATUSES.has(String(req.query.status)) ? String(req.query.status) : null;
        const severity = req.query.severity && VALID_SEVERITIES.has(String(req.query.severity)) ? String(req.query.severity) : null;

        let query = supabase
            .from("proctoring_alerts")
            .select("*, exam_candidates(registration_id, full_name, student_class)")
            .order("created_at", { ascending: false })
            .limit(100);
        if (examId) query = query.eq("exam_id", examId);
        if (status) query = query.eq("status", status);
        if (severity) query = query.eq("severity", severity);

        const { data, error } = await query;
        if (error) throw error;
        return res.json({ success: true, alerts: data || [] });
    } catch (error) {
        console.error("[listProctoringAlerts] error:", error);
        return res.status(500).json({ success: false, message: "Unable to load proctoring alerts" });
    }
};

const updateProctoringAlertStatus = async (req, res) => {
    try {
        const { alertId } = req.params;
        if (!isUuid(alertId)) return res.status(400).json({ success: false, message: "Invalid alertId" });
        const nextStatus = VALID_ALERT_STATUSES.has(req.body?.status) ? req.body.status : null;
        if (!nextStatus) return res.status(400).json({ success: false, message: "Valid alert status is required" });

        const nowIso = new Date().toISOString();
        const { data, error } = await supabase
            .from("proctoring_alerts")
            .update({
                status: nextStatus,
                acknowledged_by: req.admin.id,
                acknowledged_at: nowIso
            })
            .eq("id", alertId)
            .select("*")
            .maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ success: false, message: "Alert not found" });

        await logAdminAction(req.admin.id, "UPDATE", "proctoring_alert", alertId, { status: nextStatus });
        emitToExamAdmins(data.exam_id, "proctoring:alert_updated", data);
        return res.json({ success: true, alert: data });
    } catch (error) {
        console.error("[updateProctoringAlertStatus] error:", error);
        return res.status(500).json({ success: false, message: "Unable to update alert status" });
    }
};

const listProctoringActions = async (req, res) => {
    try {
        const examId = req.query.examId && isUuid(String(req.query.examId)) ? String(req.query.examId) : null;
        const sessionId = req.query.sessionId && isUuid(String(req.query.sessionId)) ? String(req.query.sessionId) : null;
        let query = supabase
            .from("proctoring_actions")
            .select("*, exam_candidates(registration_id, full_name, student_class), admin_users(name, email)")
            .order("created_at", { ascending: false })
            .limit(100);
        if (examId) query = query.eq("exam_id", examId);
        if (sessionId) query = query.eq("exam_session_id", sessionId);

        const { data, error } = await query;
        if (error) throw error;
        return res.json({ success: true, actions: data || [] });
    } catch (error) {
        console.error("[listProctoringActions] error:", error);
        return res.status(500).json({ success: false, message: "Unable to load proctoring action history" });
    }
};

const listProctoringEvidence = async (req, res) => {
    try {
        const examId = req.query.examId && isUuid(String(req.query.examId)) ? String(req.query.examId) : null;
        const candidateId = req.query.candidateId && isUuid(String(req.query.candidateId)) ? String(req.query.candidateId) : null;

        let evQuery = supabase
            .from("proctoring_evidence")
            .select("*, exam_candidates(registration_id, full_name, student_class)")
            .order("captured_at", { ascending: false })
            .limit(50);
        if (examId) evQuery = evQuery.eq("exam_id", examId);
        if (candidateId) evQuery = evQuery.eq("candidate_id", candidateId);

        let shotQuery = supabase
            .from("system_check_screenshots")
            .select("id, exam_id, candidate_id, session_id, storage_path, captured_at, exam_candidates(registration_id, full_name, student_class)")
            .order("captured_at", { ascending: false })
            .limit(50);
        if (examId) shotQuery = shotQuery.eq("exam_id", examId);
        if (candidateId) shotQuery = shotQuery.eq("candidate_id", candidateId);

        const [evRes, shotRes] = await Promise.all([evQuery, shotQuery]);
        const items = [];
        for (const r of evRes.data || []) {
            items.push({
                id: r.id,
                source: "evidence",
                evidenceType: r.evidence_type,
                storageBucket: r.storage_bucket,
                storagePath: r.storage_path,
                candidate: r.exam_candidates || null,
                examId: r.exam_id,
                candidateId: r.candidate_id,
                sessionId: r.exam_session_id,
                capturedAt: r.captured_at,
                metadata: r.metadata || null
            });
        }
        for (const s of shotRes.data || []) {
            items.push({
                id: s.id,
                source: "system_check_screenshot",
                evidenceType: "WEBCAM_SNAPSHOT",
                storageBucket: "system-check-screenshots",
                storagePath: s.storage_path,
                imageUrl: `/api/admin/system-check-screenshots/${s.id}/image`,
                candidate: s.exam_candidates || null,
                examId: s.exam_id,
                candidateId: s.candidate_id,
                sessionId: s.session_id,
                capturedAt: s.captured_at
            });
        }
        items.sort((a, b) => new Date(b.capturedAt || 0).getTime() - new Date(a.capturedAt || 0).getTime());
        return res.json({ success: true, evidence: items });
    } catch (error) {
        console.error("[listProctoringEvidence] error:", error);
        return res.status(500).json({ success: false, message: "Unable to load evidence index" });
    }
};

const getStudentControlState = async (req, res) => {
    try {
        const { candidateId } = req.student;
        const { data: session, error } = await supabase
            .from("exam_sessions")
            .select("id, exam_id, status, paused_at, pause_reason, total_paused_seconds, terminated_at, termination_reason, submitted_at, deadline_at, question_started_at, seconds_per_question")
            .eq("candidate_id", candidateId)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
        if (error) throw error;
        if (!session) return res.json({ success: true, status: "NOT_STARTED", latestWarning: null });

        let latestWarning = null;
        try {
            const { data: warnAction } = await supabase
                .from("proctoring_actions")
                .select("id, reason, metadata, created_at")
                .eq("exam_session_id", session.id)
                .eq("action_type", "WARN")
                .order("created_at", { ascending: false })
                .limit(1)
                .maybeSingle();
            if (warnAction) {
                latestWarning = {
                    id: warnAction.id,
                    message: warnAction.metadata?.message || warnAction.reason,
                    issuedAt: warnAction.created_at
                };
            }
        } catch {
            // Optional table before 026
        }

        return res.json({
            success: true,
            sessionId: session.id,
            examId: session.exam_id,
            status: session.status,
            pausedAt: session.paused_at || null,
            pauseReason: session.pause_reason || null,
            totalPausedSeconds: session.total_paused_seconds || 0,
            terminatedAt: session.terminated_at || null,
            terminationReason: session.termination_reason || null,
            submittedAt: session.submitted_at || null,
            timing: session.status === "IN_PROGRESS" ? attemptTiming(session) : null,
            latestWarning
        });
    } catch (error) {
        console.error("[getStudentControlState] error:", error);
        return res.status(500).json({ success: false, message: "Unable to check examination status" });
    }
};

module.exports = {
    warnStudentSession,
    pauseStudentSession,
    resumeStudentSession,
    forceSubmitStudentSession,
    terminateStudentSession,
    getProctoringPolicy,
    updateProctoringPolicy,
    listProctoringAlerts,
    updateProctoringAlertStatus,
    listProctoringActions,
    listProctoringEvidence,
    getStudentControlState
};

