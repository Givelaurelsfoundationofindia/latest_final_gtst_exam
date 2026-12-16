const supabase = require("../config/examSupabase");
const { emitToExamAdmins } = require("../realtime/socketServer");

const DEFAULT_EVENT_WEIGHTS = Object.freeze({
    TAB_HIDDEN: 10,
    TAB_VISIBLE: 0,
    TAB_SWITCH: 10,
    WINDOW_BLUR: 10,
    FULLSCREEN_EXIT: 12,
    COPY_ATTEMPT: 5,
    PASTE_ATTEMPT: 5,
    COPY_PASTE: 5,
    RIGHT_CLICK: 5,
    NO_FACE: 10,
    MULTIPLE_FACE: 18,
    CAMERA_STOPPED: 15,
    CAMERA_DISABLED: 15,
    MICROPHONE_DISABLED: 12,
    SCREEN_STOPPED: 12,
    NETWORK_DISCONNECTED: 2,
    NETWORK_DISCONNECT: 2,
    NETWORK_RECONNECTED: 0,
    NETWORK_RECONNECT: 0,
    MULTIPLE_SESSION: 25,
    EXAM_LEFT: 15,
    ADMIN_WARNING: 0
});

const DEFAULT_POLICY = Object.freeze({
    warnThreshold: 30,
    highRiskThreshold: 60,
    criticalThreshold: 100,
    autoAlertEnabled: true,
    autoDisqualify: false,
    eventWeights: DEFAULT_EVENT_WEIGHTS
});

function normalizePolicyRow(row) {
    if (!row) {
        return {
            id: null,
            examId: null,
            ...DEFAULT_POLICY,
            eventWeights: { ...DEFAULT_EVENT_WEIGHTS }
        };
    }
    const rawWeights = row.event_weights && typeof row.event_weights === "object" ? row.event_weights : {};
    const mergedWeights = { ...DEFAULT_EVENT_WEIGHTS };
    for (const [k, v] of Object.entries(rawWeights)) {
        if (Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 50) {
            mergedWeights[k] = Math.round(Number(v));
        }
    }
    const warnThreshold = Math.max(1, Math.round(Number(row.warn_threshold) || DEFAULT_POLICY.warnThreshold));
    const highRiskThreshold = Math.max(warnThreshold, Math.round(Number(row.high_risk_threshold) || DEFAULT_POLICY.highRiskThreshold));
    const criticalThreshold = Math.max(highRiskThreshold, Math.round(Number(row.critical_threshold) || DEFAULT_POLICY.criticalThreshold));

    return {
        id: row.id || null,
        examId: row.exam_id || null,
        warnThreshold,
        highRiskThreshold,
        criticalThreshold,
        autoAlertEnabled: row.auto_alert_enabled !== false,
        // Never allow single-event auto-disqualification; admin termination requires explicit action.
        autoDisqualify: false,
        eventWeights: mergedWeights,
        updatedAt: row.updated_at || null
    };
}

async function getEffectivePolicy(examId = null) {
    try {
        if (examId) {
            const { data: examPolicy, error } = await supabase
                .from("proctoring_policies")
                .select("*")
                .eq("exam_id", examId)
                .maybeSingle();
            if (!error && examPolicy) return normalizePolicyRow(examPolicy);
        }
        const { data: globalPolicy, error: gErr } = await supabase
            .from("proctoring_policies")
            .select("*")
            .is("exam_id", null)
            .maybeSingle();
        if (!gErr && globalPolicy) return normalizePolicyRow(globalPolicy);
    } catch {
        // Optional table before migration 026 is applied
    }
    return normalizePolicyRow(null);
}

function computeRiskLevel(score, policy) {
    if (score >= policy.criticalThreshold) return "CRITICAL";
    if (score >= policy.highRiskThreshold) return "HIGH";
    if (score >= policy.warnThreshold) return "MEDIUM";
    return "LOW";
}

async function evaluateSessionRisk({
    sessionId,
    examId,
    candidateId,
    eventId = null,
    eventType,
    eventMessage = null
}) {
    const policy = await getEffectivePolicy(examId);
    const weight = Number(policy.eventWeights[eventType] ?? 0);

    let events = [];
    const { data: eventRows, error: evErr } = await supabase
        .from("exam_events")
        .select("id, event_type")
        .eq("session_id", sessionId);

    if (!evErr && Array.isArray(eventRows)) {
        events = eventRows;
    }

    const totalScore = events.reduce((sum, ev) => {
        const w = Number(policy.eventWeights[ev.event_type] ?? 0);
        return sum + (Number.isFinite(w) ? Math.max(0, w) : 0);
    }, 0);
    const riskLevel = computeRiskLevel(totalScore, policy);

    try {
        if (eventId && weight > 0) {
            await supabase
                .from("exam_events")
                .update({ risk_weight: weight })
                .eq("id", eventId);
        }
    } catch {
        // Ignore if column not yet migrated
    }

    try {
        await supabase
            .from("exam_sessions")
            .update({ risk_score: totalScore, risk_level: riskLevel })
            .eq("id", sessionId);
    } catch {
        // Ignore if risk_score columns not yet migrated
    }

    let createdAlert = null;
    const isThresholdCrossed = ["MEDIUM", "HIGH", "CRITICAL"].includes(riskLevel);
    const isCriticalSecurityEvent = eventType === "MULTIPLE_SESSION";

    if (policy.autoAlertEnabled && (isThresholdCrossed || isCriticalSecurityEvent)) {
        const alertType = isCriticalSecurityEvent
            ? "MULTIPLE_SESSION"
            : riskLevel === "CRITICAL"
                ? "CRITICAL_RISK_SCORE"
                : riskLevel === "HIGH"
                    ? "HIGH_RISK_SCORE"
                    : "SUSPICIOUS_ACTIVITY_THRESHOLD";

        const severity = isCriticalSecurityEvent && riskLevel === "LOW" ? "HIGH" : riskLevel;

        try {
            const { data: openAlert } = await supabase
                .from("proctoring_alerts")
                .select("id, risk_score")
                .eq("exam_session_id", sessionId)
                .eq("alert_type", alertType)
                .eq("status", "OPEN")
                .order("created_at", { ascending: false })
                .limit(1)
                .maybeSingle();

            if (!openAlert) {
                const title = isCriticalSecurityEvent
                    ? "Multiple active session attempt detected"
                    : `Cumulative risk score reached ${totalScore} (${riskLevel})`;
                const description = eventMessage
                    ? `Triggered by ${eventType}: ${eventMessage}`
                    : `Triggered by ${eventType}`;

                const { data: inserted } = await supabase
                    .from("proctoring_alerts")
                    .insert({
                        exam_id: examId,
                        candidate_id: candidateId,
                        exam_session_id: sessionId,
                        alert_type: alertType,
                        severity,
                        risk_score: totalScore,
                        title,
                        description,
                        status: "OPEN",
                        metadata: { eventType, weight, eventCount: events.length }
                    })
                    .select("*")
                    .single();
                createdAlert = inserted || null;
            } else if ((openAlert.risk_score || 0) < totalScore) {
                const { data: updatedAlert } = await supabase
                    .from("proctoring_alerts")
                    .update({
                        risk_score: totalScore,
                        severity,
                        metadata: { eventType, weight, eventCount: events.length }
                    })
                    .eq("id", openAlert.id)
                    .select("*")
                    .single();
                createdAlert = updatedAlert || openAlert;
            }
        } catch {
            // Optional alert table before migration 026
        }
    }

    emitToExamAdmins(examId, "proctoring:event", {
        sessionId,
        examId,
        candidateId,
        eventType,
        eventMessage,
        riskScore: totalScore,
        riskLevel,
        alert: createdAlert,
        timestamp: new Date().toISOString()
    });

    if (createdAlert) {
        emitToExamAdmins(examId, "proctoring:alert", createdAlert);
    }

    return {
        riskScore: totalScore,
        riskLevel,
        weightApplied: weight,
        alert: createdAlert
    };
}

module.exports = {
    DEFAULT_EVENT_WEIGHTS,
    DEFAULT_POLICY,
    normalizePolicyRow,
    getEffectivePolicy,
    computeRiskLevel,
    evaluateSessionRisk
};

