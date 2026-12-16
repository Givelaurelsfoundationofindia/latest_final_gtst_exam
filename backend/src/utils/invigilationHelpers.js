const { normalizeClassName } = require("../controllers/_examShared");

const LIVE_INVIGILATION_PRIVACY_NOTICE = Object.freeze({
    version: "2026-12-v3",
    title: "Live Examination Video Invigilation & Recording Notice",
    monitored: "Your webcam video stream, screen-sharing stream, microphone status, and connection health are streamed live via Cloudflare Realtime SFU while you take the examination.",
    access: "Only authorized GTST+ examination administrators and invigilators can view live streams, contact you, or inspect archived examination recordings.",
    audioPolicy: "Your microphone monitoring stream respects your browser permissions; two-way invigilator voice calls activate full talkback only when an administrator sends a call request and you click Accept.",
    retentionPolicy: "When server-side examination recording is enabled for an exam, independent encrypted webcam and screen segments (AES-256-GCM / KMS) are securely archived with audit trails for post-exam integrity review under strict retention policy."
});

/** Returns true only when LIVE_INVIGILATION_ENABLED is explicitly "true". */
function isLiveInvigilationEnabled() {
    return String(process.env.LIVE_INVIGILATION_ENABLED || "").trim().toLowerCase() === "true";
}

function getRoomShardSize() {
    const parsed = Number(process.env.LIVE_INVIGILATION_ROOM_SHARD_SIZE);
    if (!Number.isFinite(parsed) || parsed <= 0) return 50;
    return Math.max(10, Math.min(200, Math.floor(parsed)));
}

/**
 * Normalizes a student/exam class string into a stable shard room key and integer.
 */
function buildClassIdentityKey(className) {
    const cleanName = typeof className === "string" && className.trim() ? className.trim() : "General";
    const normalized = normalizeClassName(cleanName);
    const classKey = normalized !== null
        ? String(normalized)
        : cleanName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "general";
    return {
        classKey,
        normalizedClass: normalized,
        className: normalized !== null ? `Class ${normalized}` : cleanName
    };
}

/**
 * Derives an exam slot key and display label from exam scheduling metadata.
 */
function deriveSlotForExam(exam) {
    if (!exam?.exam_start_at) {
        return { slotKey: "DEFAULT", slotLabel: "Default Slot" };
    }
    const startMs = Date.parse(exam.exam_start_at);
    if (!Number.isFinite(startMs)) {
        return { slotKey: "DEFAULT", slotLabel: "Default Slot" };
    }
    const startIso = new Date(startMs).toISOString();
    const compactKey = startIso.replace(/[-:]/g, "").slice(0, 13);
    const endLabel = Number.isFinite(exam.duration_minutes) && exam.duration_minutes > 0
        ? ` (${exam.duration_minutes}m)`
        : "";
    return {
        slotKey: `SLOT_${compactKey}`,
        slotLabel: `${startIso.slice(0, 16).replace("T", " ")} UTC${endLabel}`
    };
}

function buildVideoRoomName({ examId, classKey, slotKey, shardIndex = 0 }) {
    const examShort = String(examId || "").replace(/-/g, "").slice(0, 8).toLowerCase() || "exam";
    const safeClass = String(classKey || "gen").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16);
    const safeSlot = String(slotKey || "DEFAULT").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 20);
    return `gtst_invig_${examShort}_c${safeClass}_${safeSlot}_s${shardIndex}`;
}

function buildAudioRoomName(callId) {
    return `gtst_call_${String(callId)}`;
}

module.exports = {
    LIVE_INVIGILATION_PRIVACY_NOTICE,
    isLiveInvigilationEnabled,
    getRoomShardSize,
    buildClassIdentityKey,
    deriveSlotForExam,
    buildVideoRoomName,
    buildAudioRoomName
};
