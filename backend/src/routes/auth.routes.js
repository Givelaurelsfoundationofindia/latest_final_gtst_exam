const express = require("express");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");

const {
    login,
    heartbeat,
    logout
} = require("../controllers/auth.controller");
const studentAuth = require("../middleware/studentAuth");
const { sessionLimiter } = require("../middleware/rateLimiters");

const router = express.Router();

// Keyed by IP + a short hash of submitted Aadhaar, avoiding storage of the
// raw identifier in the rate-limit key.
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `${ipKeyGenerator(req.ip)}:${require("node:crypto").createHash("sha256").update(String(req.body?.aadhaarNumber ?? "").replace(/\s+/g, "")).digest("hex").slice(0, 16)}`,
    message: { success: false, message: "Too many login attempts. Please try again later." }
});

router.post("/login", loginLimiter, login);
router.post("/heartbeat", studentAuth, sessionLimiter, heartbeat);
router.post("/logout", sessionLimiter, logout);

module.exports = router;
