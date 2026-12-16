const { AccessToken, TrackSource, WebhookReceiver } = require("livekit-server-sdk");
const { normalizeClassName } = require("../controllers/_examShared");

const LIVE_INVIGILATION_PRIVACY_NOTICE = Object.freeze({
    version: "2026-11-v1",
    title: "Live Examination Video Invigilation Notice",
    monitored: "Your webcam video stream and proctoring connection status are monitored live while you are in the examination.",
    access: "Only authorized GTST+ examination administrators and invigilators can view your live video or contact you.",
    audioPolicy: "Your microphone is never transmitted for two-way audio unless an administrator sends a call request and you explicitly click Accept.",
    retentionPolicy: "Continuous video and two-way audio calls are streamed live and are not recorded by default. Only connection metadata, activity alerts, and text messages are retained for exam audit."
});

/** Returns true only when LIVE_INVIGILATION_ENABLED is explicitly "true". */
function isLiveInvigilationEnabled() {
    return String(process.env.LIVE_INVIGILATION_ENABLED || "").trim().toLowerCase() === "true";
}

/** Reads LiveKit credentials dynamically from environment variables. */
function getLiveKitConfig() {
    return {
        url: String(process.env.LIVEKIT_URL || "").trim(),
        apiKey: String(process.env.LIVEKIT_API_KEY || "").trim(),
        apiSecret: String(process.env.LIVEKIT_API_SECRET || "").trim()
    };
}

function isLiveKitConfigured() {
    const { url, apiKey, apiSecret } = getLiveKitConfig();
    return Boolean(url && apiKey && apiSecret);
}

function getRoomShardSize() {
    const parsed = Number(process.env.LIVE_INVIGILATION_ROOM_SHARD_SIZE);
    if (!Number.isFinite(parsed) || parsed <= 0) return 50;
    return Math.max(10, Math.min(200, Math.floor(parsed)));
}

/**
 * Normalizes a student/exam class string into a stable room key and integer.
 * Matches _examShared.normalizeClassName so "Class 10" and "10" land in the same room.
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
 * Unscheduled exams share the deterministic DEFAULT slot.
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
    const compactKey = startIso.replace(/[-:]/g, "").slice(0, 13); // YYYYMMDDTHHMM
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

async function signGrantToken({ identity, name, metadata, grant, ttlSeconds }) {
    const { url, apiKey, apiSecret } = getLiveKitConfig();
    if (!url || !apiKey || !apiSecret) {
        const err = new Error("LiveKit credentials are not configured on the server");
        err.code = "LIVEKIT_NOT_CONFIGURED";
        err.status = 503;
        throw err;
    }

    const token = new AccessToken(apiKey, apiSecret, {
        identity,
        name: name || identity,
        metadata: metadata ? JSON.stringify(metadata) : undefined,
        ttl: ttlSeconds
    });
    token.addGrant(grant);

    const jwt = await token.toJwt();
    return {
        url,
        token: jwt,
        identity,
        expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString()
    };
}

/**
 * Issues a student camera + screen-share publish token. canSubscribe is strictly
 * false so students can never receive another candidate's camera or screen stream.
 */
function issueStudentVideoToken({ candidateId, registrationId, displayName, roomName, ttlSeconds = 14400 }) {
    return signGrantToken({
        identity: `student:${candidateId}`,
        name: displayName || registrationId || "Student",
        metadata: { role: "student", candidateId, registrationId },
        ttlSeconds,
        grant: {
            roomJoin: true,
            room: roomName,
            canPublish: true,
            canPublishSources: [TrackSource.CAMERA, TrackSource.SCREEN_SHARE],
            canSubscribe: false,
            canPublishData: true
        }
    });
}

/**
 * Issues a subscribe-only admin invigilation token for one monitoring room.
 */
function issueAdminMonitorToken({ adminId, adminName, roomName, ttlSeconds = 14400 }) {
    return signGrantToken({
        identity: `admin:${adminId}`,
        name: adminName || "Invigilator",
        metadata: { role: "admin", adminId },
        ttlSeconds,
        grant: {
            roomJoin: true,
            room: roomName,
            canPublish: false,
            canSubscribe: true,
            canPublishData: true
        }
    });
}

/**
 * Issues a scoped microphone-only token inside a dedicated 1-to-1 private call room.
 */
function issuePrivateAudioToken({ identity, name, role, audioRoomName, ttlSeconds = 7200 }) {
    return signGrantToken({
        identity,
        name,
        metadata: { role, callRoom: audioRoomName },
        ttlSeconds,
        grant: {
            roomJoin: true,
            room: audioRoomName,
            canPublish: true,
            canPublishSources: [TrackSource.MICROPHONE],
            canSubscribe: true,
            canPublishData: true
        }
    });
}

async function verifyLiveKitWebhook(rawBody, authHeader) {
    const { apiKey, apiSecret } = getLiveKitConfig();
    if (!apiKey || !apiSecret) {
        const err = new Error("LiveKit webhook verification is not configured");
        err.code = "LIVEKIT_NOT_CONFIGURED";
        err.status = 503;
        throw err;
    }
    const receiver = new WebhookReceiver(apiKey, apiSecret);
    return receiver.receive(rawBody, authHeader);
}

module.exports = {
    LIVE_INVIGILATION_PRIVACY_NOTICE,
    isLiveInvigilationEnabled,
    getLiveKitConfig,
    isLiveKitConfigured,
    getRoomShardSize,
    buildClassIdentityKey,
    deriveSlotForExam,
    buildVideoRoomName,
    buildAudioRoomName,
    issueStudentVideoToken,
    issueAdminMonitorToken,
    issuePrivateAudioToken,
    verifyLiveKitWebhook
};

