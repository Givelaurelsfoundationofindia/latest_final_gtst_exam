const supabase = require("../config/examSupabase");
const { getExamSettings, SESSION_FORBIDDEN_BODY } = require("./_examShared");
const { isUuid } = require("../utils/validation");
const { evaluateSessionRisk } = require("../services/riskScoring.service");


// =====================================================
// ALLOWED PROCTORING EVENTS
// =====================================================

const ALLOWED_EVENTS = [
    "MULTIPLE_FACE",
    "NO_FACE",
    "CAMERA_DISABLED",
    "MICROPHONE_DISABLED",
    "TAB_SWITCH",
    "WINDOW_BLUR",
    "FULLSCREEN_EXIT",
    "RIGHT_CLICK",
    "COPY_PASTE",
    "NETWORK_DISCONNECT",
    "NETWORK_RECONNECT",
    "EXAM_LEFT",
    "TAB_HIDDEN",
    "TAB_VISIBLE",
    "COPY_ATTEMPT",
    "PASTE_ATTEMPT",
    "SCREEN_STOPPED",
    "CAMERA_STOPPED",
    "NETWORK_DISCONNECTED",
    "NETWORK_RECONNECTED",
    "MULTIPLE_SESSION"
];


// =====================================================
// CAPTURE ONLY
// =====================================================
//
// Violations are recorded, never limited: there is no warning cap and no
// proctoring event ever blocks an attempt. Every event is stored in
// exam_events for the admin Violations page, and
// exam_sessions.proctoring_warning_count is kept as the attempt's running
// violation total (informational events are stored but not counted).

const MAX_EVENT_MESSAGE_LENGTH = 500;


// =====================================================
// EVENTS THAT ARE WARNINGS DURING EXAM
// =====================================================

const DURING_EXAM_WARNING_EVENTS = [
    "MULTIPLE_FACE",
    "NO_FACE",
    "CAMERA_DISABLED",
    "CAMERA_STOPPED",
    "MICROPHONE_DISABLED",
    "TAB_SWITCH",
    "TAB_HIDDEN",
    "WINDOW_BLUR",
    "FULLSCREEN_EXIT",
    "RIGHT_CLICK",
    "SCREEN_STOPPED",
    "MULTIPLE_SESSION",
    "EXAM_LEFT"
];

// NETWORK_DISCONNECT/NETWORK_RECONNECT/TAB_VISIBLE are informational only —
// a flaky connection isn't cheating, so they're recorded (visible to admins in
// Violations/Monitoring) without incrementing violation count.
// COPY_PASTE / COPY_ATTEMPT / PASTE_ATTEMPT are informational in exam_events
// and weighted safely in server-side riskScoring.service.js.

const EVENT_REQUIREMENT_SETTING = {
    MULTIPLE_FACE: "faceDetectionEnabled",
    NO_FACE: "faceDetectionEnabled",
    CAMERA_DISABLED: "cameraRequired",
    CAMERA_STOPPED: "cameraRequired",
    MICROPHONE_DISABLED: "microphoneRequired",
    FULLSCREEN_EXIT: "fullscreenRequired",
    TAB_SWITCH: "tabSwitchMonitoringEnabled",
    TAB_HIDDEN: "tabSwitchMonitoringEnabled",
    TAB_VISIBLE: "tabSwitchMonitoringEnabled",
    WINDOW_BLUR: "tabSwitchMonitoringEnabled",
    NETWORK_DISCONNECT: "networkMonitoringEnabled",
    NETWORK_RECONNECT: "networkMonitoringEnabled",
    NETWORK_DISCONNECTED: "networkMonitoringEnabled",
    NETWORK_RECONNECTED: "networkMonitoringEnabled"
};


// =====================================================
// RECORD PROCTORING EVENT
// =====================================================

const recordEvent = async (req, res) => {
    try {
        const { sessionId, eventType, eventMessage, clientEventId, occurredAt } = req.body;
        const { candidateId, loginSessionId } = req.student;
        if (!isUuid(sessionId) || !ALLOWED_EVENTS.includes(eventType)) {
            return res.status(400).json({ success: false, message: "Valid session ID and event type are required" });
        }
        if ((clientEventId != null || occurredAt != null) &&
            (!isUuid(clientEventId) || typeof occurredAt !== "string" || !Number.isFinite(Date.parse(occurredAt)))) {
            return res.status(400).json({ success: false, message: "Invalid event identity or occurrence time" });
        }
        const { data: session, error } = await supabase.from("exam_sessions")
            .select("id, candidate_id, exam_id, status").eq("id", sessionId).maybeSingle();
        if (error) throw error;
        if (!session) return res.status(404).json({ success: false, message: "Exam session not found" });
        if (session.candidate_id !== candidateId) return res.status(403).json(SESSION_FORBIDDEN_BODY);
        const settings = await getExamSettings();
        if (!settings.proctoringEnabled || (EVENT_REQUIREMENT_SETTING[eventType] && !settings[EVENT_REQUIREMENT_SETTING[eventType]])) {
            return res.json({ success: true, recorded: false, blocked: false });
        }
        const isViolation = DURING_EXAM_WARNING_EVENTS.includes(eventType);
        const { data: result, error: rpcError } = await supabase.rpc("record_exam_event", {
            p_session_id: sessionId, p_candidate_id: candidateId, p_login_session_id: loginSessionId,
            p_client_event_id: clientEventId || null, p_event_type: eventType,
            p_event_message: typeof eventMessage === "string" ? eventMessage.trim().slice(0, MAX_EVENT_MESSAGE_LENGTH) : null,
            p_occurred_at: occurredAt || null, p_is_violation: isViolation
        });
        if (rpcError) throw rpcError;
        if (result?.code) {
            const status = result.code === "ACTIVE_SESSION_REQUIRED" ? 409 : result.code === "NOT_FOUND" ? 404
                : result.code === "FORBIDDEN" || result.code === "NOT_IN_PROGRESS" ? 403 : 400;
            return res.status(status).json({ success: false, code: result.code, status: result.status,
                message: result.code === "NOT_IN_PROGRESS" ? "The event occurred after this examination ended." : "Unable to record this event." });
        }

        let risk = null;
        if (!result?.duplicate && result?.recorded) {
            try {
                risk = await evaluateSessionRisk({
                    sessionId,
                    examId: session.exam_id,
                    candidateId,
                    eventId: result.eventId || null,
                    eventType,
                    eventMessage: typeof eventMessage === "string" ? eventMessage.trim().slice(0, MAX_EVENT_MESSAGE_LENGTH) : null
                });
            } catch (riskErr) {
                console.warn("[proctoring] risk scoring warning:", riskErr.message || riskErr);
            }
        }

        return res.json({
            ...result,
            ...(risk ? { riskScore: risk.riskScore, riskLevel: risk.riskLevel } : {})
        });
    } catch (error) {
        console.error("[proctoring] atomic event save failed:", error.message);
        return res.status(503).json({ success: false, message: "Unable to save the monitoring event. It will be retried. Verify migration 020 is applied." });
    }
};
module.exports = { recordEvent };
