const express = require("express");
const crypto = require("node:crypto");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const adminJwtAuth = require("../middleware/adminJwtAuth");
const { shardStudentAuth } = require("../middleware/shardStudentAuth");
const {
    sessionLimiter,
    answerLimiter,
    studentReadLimiter
} = require("../middleware/rateLimiters");
const {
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
} = require("../controllers/gtst.controller");

const router = express.Router();

const gtstLoginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.GTST_LOGIN_RATE_LIMIT || 25),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => {
        const hashedId = crypto
            .createHash("sha256")
            .update(String(req.body?.aadhaarNumber ?? "").replace(/\s+/g, ""))
            .digest("hex")
            .slice(0, 16);
        return `${ipKeyGenerator(req.ip)}:${hashedId}`;
    },
    message: { success: false, message: "Too many login attempts. Please try again later." }
});

// Admin-protected cluster monitoring & shard journal reconciliation
router.get("/backends/status", adminJwtAuth, getBackendsStatus);
router.post("/reconcile/:shardId", adminJwtAuth, reconcileShard);

// Central student authentication, shard allocation, exam delivery, durability & recovery
router.post("/login", gtstLoginLimiter, loginAndAllocate);
router.post("/allocate", shardStudentAuth, sessionLimiter, allocateSession);
router.get("/session/:sessionId", shardStudentAuth, studentReadLimiter, getSessionState);
router.get("/recovery/:sessionId", shardStudentAuth, sessionLimiter, getRecoveryState);
router.post("/reconnect", shardStudentAuth, sessionLimiter, reconnectSession);
router.get("/questions", shardStudentAuth, studentReadLimiter, getQuestions);
router.post("/answers", shardStudentAuth, answerLimiter, saveShardAnswer);
router.get("/answers/:sessionId", shardStudentAuth, studentReadLimiter, getShardAnswers);
router.post("/submit", shardStudentAuth, sessionLimiter, submitShardExam);
router.post("/heartbeat", shardStudentAuth, studentReadLimiter, heartbeatSession);
router.get("/results/:studentId", shardStudentAuth, studentReadLimiter, getStudentResults);

module.exports = router;
