const express = require("express");
const studentAuth = require("../middleware/studentAuth");
const adminJwtAuth = require("../middleware/adminJwtAuth");
const { sessionLimiter, studentReadLimiter } = require("../middleware/rateLimiters");
const { isUuid } = require("../utils/validation");
const {
    requireLiveInvigilationEnabled,
    getConfig,
    issueStudentToken,
    joinStudentSession,
    updateStudentSessionStatus,
    leaveStudentSession,
    reportScreenShareEvent,
    auditAdminScreenView,
    getStudentInbox,
    replyToAdminMessage,
    acceptAudioCall,
    declineAudioCall,
    endAudioCall,
    listInvigilationExams,
    getDashboardStats,
    listStudents,
    getStudentDetail,
    getStudentEvents,
    issueAdminMonitorToken,
    sendAdminMessage,
    getAdminMessages,
    requestAudioCall,
    listCalls,
    getActivityHistory,
    getStudentSfuStatus,
    publishStudentSfuTracks,
    renegotiateStudentSfu,
    closeStudentSfuTracks,
    subscribeStudentAudioCallSfu,
    createAdminSfuSession,
    discoverAdminSfuTracks,
    subscribeAdminSfuTracks,
    renegotiateAdminSfu,
    closeAdminSfuTracks,
    disconnectAdminSfuSession,
    publishAdminAudioCallSfu,
    subscribeAdminAudioCallSfu
} = require("../controllers/liveInvigilation.controller");

const router = express.Router();

for (const param of ["studentId", "callId", "examId"]) {
    router.param(param, (_req, res, next, value) => {
        if (!isUuid(value)) {
            return res.status(400).json({ success: false, message: `Invalid ${param}` });
        }
        return next();
    });
}

function peekJwtPayload(req) {
    const authHeader = req.headers.authorization || "";
    const [scheme, token] = authHeader.split(" ");
    if (!scheme || scheme.toLowerCase() !== "bearer" || !token) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    try {
        const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
        return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
        return null;
    }
}

/**
 * Route Bearer tokens to adminJwtAuth or studentAuth based on the unverified
 * JWT claim hint, relying on the delegated middleware for full signature and
 * database session verification.
 */
function studentOrAdminAuth(req, res, next) {
    const payload = peekJwtPayload(req);
    if (!payload) {
        return res.status(401).json({ success: false, message: "Authentication required" });
    }
    if (payload.typ === "admin" || (payload.adminId && payload.candidateId === undefined && payload.typ !== "student")) {
        return adminJwtAuth(req, res, next);
    }
    return studentAuth(req, res, next);
}

// Public config check (un-gated so frontends can read enabled: false cleanly)
router.get("/config", getConfig);

// Student endpoints
router.post("/sessions/token", requireLiveInvigilationEnabled, studentAuth, sessionLimiter, issueStudentToken);
router.post("/sessions/join", requireLiveInvigilationEnabled, studentAuth, sessionLimiter, joinStudentSession);
router.post("/sessions/status", requireLiveInvigilationEnabled, studentAuth, sessionLimiter, updateStudentSessionStatus);
router.post("/sessions/leave", requireLiveInvigilationEnabled, studentAuth, sessionLimiter, leaveStudentSession);
router.post("/screen-share/event", requireLiveInvigilationEnabled, studentAuth, sessionLimiter, reportScreenShareEvent);
router.get("/inbox", requireLiveInvigilationEnabled, studentAuth, studentReadLimiter, getStudentInbox);
router.post("/messages/reply", requireLiveInvigilationEnabled, studentAuth, sessionLimiter, replyToAdminMessage);
router.post("/calls/:callId/accept", requireLiveInvigilationEnabled, studentAuth, sessionLimiter, acceptAudioCall);
router.post("/calls/:callId/decline", requireLiveInvigilationEnabled, studentAuth, sessionLimiter, declineAudioCall);

// Student SFU endpoints (Cloudflare Realtime Serverless SFU)
router.post("/sfu/session", requireLiveInvigilationEnabled, studentAuth, sessionLimiter, issueStudentToken);
router.get("/sfu/session/status", requireLiveInvigilationEnabled, studentAuth, studentReadLimiter, getStudentSfuStatus);
router.post("/sfu/tracks/publish", requireLiveInvigilationEnabled, studentAuth, sessionLimiter, publishStudentSfuTracks);
router.put("/sfu/renegotiate", requireLiveInvigilationEnabled, studentAuth, sessionLimiter, renegotiateStudentSfu);
router.put("/sfu/tracks/close", requireLiveInvigilationEnabled, studentAuth, sessionLimiter, closeStudentSfuTracks);
router.post("/sfu/audio-call/subscribe", requireLiveInvigilationEnabled, studentAuth, sessionLimiter, subscribeStudentAudioCallSfu);

// Dual-auth endpoint (authorized student or admin may end an active audio call)
router.post("/calls/:callId/end", requireLiveInvigilationEnabled, studentOrAdminAuth, endAudioCall);

// Admin endpoints
router.get("/exams", requireLiveInvigilationEnabled, adminJwtAuth, listInvigilationExams);
router.get("/dashboard/stats", requireLiveInvigilationEnabled, adminJwtAuth, getDashboardStats);
router.get("/students", requireLiveInvigilationEnabled, adminJwtAuth, listStudents);
router.get("/students/:studentId", requireLiveInvigilationEnabled, adminJwtAuth, getStudentDetail);
router.get("/students/:studentId/events", requireLiveInvigilationEnabled, adminJwtAuth, getStudentEvents);
router.post("/screen-share/view-audit", requireLiveInvigilationEnabled, adminJwtAuth, auditAdminScreenView);
router.post("/sessions/admin-token", requireLiveInvigilationEnabled, adminJwtAuth, createAdminSfuSession);
router.post("/sfu/admin/session", requireLiveInvigilationEnabled, adminJwtAuth, createAdminSfuSession);
router.get("/sfu/admin/tracks", requireLiveInvigilationEnabled, adminJwtAuth, discoverAdminSfuTracks);
router.post("/sfu/admin/subscribe", requireLiveInvigilationEnabled, adminJwtAuth, subscribeAdminSfuTracks);
router.put("/sfu/admin/renegotiate", requireLiveInvigilationEnabled, adminJwtAuth, renegotiateAdminSfu);
router.put("/sfu/admin/tracks/close", requireLiveInvigilationEnabled, adminJwtAuth, closeAdminSfuTracks);
router.post("/sfu/admin/disconnect", requireLiveInvigilationEnabled, adminJwtAuth, disconnectAdminSfuSession);
router.post("/sfu/admin/audio-call/publish", requireLiveInvigilationEnabled, adminJwtAuth, publishAdminAudioCallSfu);
router.post("/sfu/admin/audio-call/subscribe", requireLiveInvigilationEnabled, adminJwtAuth, subscribeAdminAudioCallSfu);
router.post("/messages", requireLiveInvigilationEnabled, adminJwtAuth, sendAdminMessage);
router.get("/messages/:studentId", requireLiveInvigilationEnabled, adminJwtAuth, getAdminMessages);
router.post("/calls/request", requireLiveInvigilationEnabled, adminJwtAuth, requestAudioCall);
router.get("/calls", requireLiveInvigilationEnabled, adminJwtAuth, listCalls);
router.get("/activity", requireLiveInvigilationEnabled, adminJwtAuth, getActivityHistory);

module.exports = router;

