// quiet: dotenv 17 otherwise prints a promotional tip on every start.
// In production the host usually injects real env vars and no .env exists.
require("dotenv").config({ quiet: true });

const express = require("express");
const http = require("node:http");
const cors = require("cors");
const helmet = require("helmet");
const multer = require("multer");
const { initSocketServer, closeSocketServer } = require("./realtime/socketServer");
const { MOCK_VIDEO_MAX_MB } = require("./middleware/upload");
const { resolveTrustProxy } = require("./utils/trustProxy");
const examSupabase = require("./config/examSupabase");
const { closeRdsPool, closeRecordingRdsPool, checkRdsHealth } = require("./config/rds");

const examRoutes = require("./routes/exam.routes");
const answerRoutes = require("./routes/answer.routes");
const sessionRoutes = require("./routes/session.routes");
const authRoutes = require("./routes/auth.routes");
const proctoringRoutes = require("./routes/proctoring.routes");
const adminAuthRoutes = require("./routes/adminAuth.routes");
const adminRoutes = require("./routes/admin.routes");
const liveInvigilationRoutes = require("./routes/liveInvigilation.routes");
const recordingRoutes = require("./modules/recording/recording.routes");
const {
    studentRecordingRouter,
    adminCameraRecordingRouter
} = require("./routes/invigilationRecording.routes");
const gtstRoutes = require("./routes/gtst.routes");
const { handleLiveKitWebhook } = require("./controllers/liveInvigilation.controller");
const { defaultTracker } = require("./monitoring/healthMetrics");

// Refuse to start with missing, weak or shared token secrets. Equal
// secrets would let a token minted for one audience verify for the other,
// so student and admin secrets must differ. Values are never logged.
(function assertJwtSecrets() {
    const problems = [];
    for (const name of ["STUDENT_JWT_SECRET", "ADMIN_JWT_SECRET"]) {
        const value = process.env[name];
        if (!value) problems.push(`${name} is not set`);
        else if (value.length < 32) problems.push(`${name} must be at least 32 characters`);
    }
    if (process.env.STUDENT_JWT_SECRET && process.env.STUDENT_JWT_SECRET === process.env.ADMIN_JWT_SECRET) {
        problems.push("STUDENT_JWT_SECRET and ADMIN_JWT_SECRET must be different");
    }
    if (problems.length) {
        console.error(`Refusing to start: ${problems.join("; ")}. See backend/.env.example.`);
        process.exit(1);
    }
})();

const app = express();

const PORT = process.env.PORT || 5000;
const IS_PRODUCTION = process.env.NODE_ENV === "production";

// Keep clock-related JWT/Supabase failures diagnosable without exposing
// secrets. Supabase rejects tokens whose iat is ahead of its clock.
console.log(`Backend clock: ${new Date().toISOString()}`);

// Real client IP for rate limiting — see utils/trustProxy.js. Set before
// any route so every limiter sees the same req.ip.
const TRUST_PROXY = resolveTrustProxy();
app.set("trust proxy", TRUST_PROXY);
console.log(`Trust proxy: ${JSON.stringify(TRUST_PROXY)}`);

// Security
app.use(helmet());
app.use(defaultTracker.requestMiddleware());


// CORS
// Allows the student portal's Vite dev server (port 5173) whether it's
// opened via localhost or via the machine's LAN IP (e.g. testing from a
// phone on the same network), plus any origin explicitly listed in
// ADMIN_ALLOWED_ORIGINS for the separate Exam Admin Dashboard, plus any
// origin explicitly listed in STUDENT_ALLOWED_ORIGINS for the student
// portal's real deployed domain(s) — never a blanket wildcard. The
// LAN-IP branch is restricted to actual private address ranges (RFC
// 1918: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16) rather than any IPv4
// literal, so it can't be satisfied by an arbitrary public IP.
//
// STUDENT_ALLOWED_ORIGINS exists because ALLOWED_ORIGIN_PATTERN only
// ever matches port 5173 on localhost/a private LAN IP — i.e. only dev.
// Without it, once this backend and the student portal are deployed to
// real public hostnames, every request from the deployed student portal
// would be rejected here (CORS has no concept of "same app, different
// environment"). Empty/unset by default, so this is purely additive: it
// changes nothing about today's dev behavior until it's actually set.
const ALLOWED_ORIGIN_PATTERN = /^https?:\/\/(localhost|127\.0\.0\.1|10(\.\d{1,3}){3}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}|192\.168(\.\d{1,3}){2}):5173$/;

const ADMIN_ALLOWED_ORIGINS = (process.env.ADMIN_ALLOWED_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

const STUDENT_ALLOWED_ORIGINS = (process.env.STUDENT_ALLOWED_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

const corsOriginDelegate = (origin, callback) => {
    if (
        !origin ||
        // The localhost/LAN dev-server pattern is development-only; a
        // production deployment lists its real origins explicitly.
        (!IS_PRODUCTION && ALLOWED_ORIGIN_PATTERN.test(origin)) ||
        ADMIN_ALLOWED_ORIGINS.includes(origin) ||
        STUDENT_ALLOWED_ORIGINS.includes(origin)
    ) {
        callback(null, true);
    } else {
        callback(new Error("Not allowed by CORS"));
    }
};

app.use(cors({ origin: corsOriginDelegate }));

// Raw-body route for signed LiveKit webhooks must run before express.json().
app.post(
    "/api/live-invigilation/webhooks/livekit",
    express.text({ type: ["application/webhook+json", "application/json"], limit: "100kb" }),
    handleLiveKitWebhook
);

const { requireInternalGatewayAuth } = require("./middleware/internalGatewayAuth");

// JSON parser — preserves rawBodyString for strict internal gateway HMAC verification.
app.use(express.json({
    limit: "100kb",
    verify: (req, _res, buf) => {
        req.rawBodyString = buf ? buf.toString("utf8") : "";
    }
}));

// Enforce replay-protected internal gateway auth on Shard APIs when running as an isolated shard behind the Central Coordinator.
app.use("/api/exam", requireInternalGatewayAuth());

// Exam routes
app.use("/api/exam", examRoutes);
app.use("/api/exam", answerRoutes);
app.use("/api/exam/session", sessionRoutes);
app.use("/api/exam/auth", authRoutes);
app.use("/api/exam/proctoring", proctoringRoutes);

// Admin routes — JWT-based, entirely separate auth system from the
// student side. Only ever touch examSupabase, never registrationSupabase.
app.use("/api/admin/auth", adminAuthRoutes);
app.use("/api/admin", adminRoutes);

// Additive live invigilation & communication routes (feature-flagged).
app.use("/api/live-invigilation", liveInvigilationRoutes);

// Admin-authenticated exam recording management & decrypted playback proxy.
app.use("/api/admin/recordings", recordingRoutes);

// Continuous camera-only exam recording (direct browser -> Supabase Storage signed uploads).
app.use("/api/invigilation", studentRecordingRouter);
app.use("/api/admin/camera-recordings", adminCameraRecordingRouter);

// Central multi-account shard allocation, durability & recovery API.
app.use("/api/gtst", gtstRoutes);

async function checkExamDbProbe() {
    const useRds = Boolean(examSupabase.__isRdsDriver || examSupabase.driver === "rds");
    if (typeof examSupabase.healthCheck === "function") {
        return { driver: useRds ? "rds" : "supabase", ...(await examSupabase.healthCheck()) };
    }
    if (useRds) {
        return { driver: "rds", ...(await checkRdsHealth()) };
    }
    const started = Date.now();
    const { error } = await examSupabase.from("exams").select("id").limit(1);
    if (error) throw error;
    return { driver: "supabase", ok: true, latencyMs: Date.now() - started };
}

// Home route
app.get("/", (req, res) => {
    res.json({
        success: true,
        message: "GTST+ 2026 Exam Portal Backend is running"
    });
});

// Process liveness probes (/health and /api/health)
const livenessHandler = (_req, res) => {
    res.json({
        success: true,
        server: "online",
        backendId: process.env.BACKEND_ID || process.env.SHARD_ID || "gtst-backend",
        shardId: process.env.SHARD_ID || "local",
        serverTime: new Date().toISOString()
    });
};
app.get("/health", livenessHandler);
app.get("/api/health", livenessHandler);

// Readiness probes (/health/ready and /api/ready) — verifies DB + capacity readiness
const readinessHandler = async (_req, res) => {
    try {
        const snapshot = await defaultTracker.collectSnapshot(checkExamDbProbe);
        if (!snapshot.db.connected || !snapshot.healthyForAllocation) {
            return res.status(503).json({
                success: false,
                ready: false,
                backendId: snapshot.backendId,
                shardId: snapshot.shardId,
                reasons: snapshot.disqualificationReasons,
                message: !snapshot.db.connected
                    ? "Exam database is temporarily unavailable"
                    : "Backend capacity threshold exceeded"
            });
        }
        return res.json({
            success: true,
            ready: true,
            backendId: snapshot.backendId,
            shardId: snapshot.shardId,
            serverTime: snapshot.serverTime,
            examDb: {
                driver: snapshot.db.driver,
                ok: true,
                latencyMs: snapshot.db.latencyMs,
                totalCount: snapshot.db.totalCount,
                idleCount: snapshot.db.idleCount,
                waitingCount: snapshot.db.waitingCount,
                availableConnections: snapshot.db.availableConnections
            }
        });
    } catch (error) {
        console.error("[readiness] Exam DB check failed:", error.code || error.message || "unknown error");
        return res.status(503).json({
            success: false,
            ready: false,
            message: "Exam database is temporarily unavailable"
        });
    }
};
app.get("/health/ready", readinessHandler);
app.get("/api/ready", async (_req, res) => {
    try {
        const probe = await checkExamDbProbe();
        if (probe?.ok === false || probe?.connected === false) {
            return res.status(503).json({
                success: false,
                ready: false,
                message: "Exam database is temporarily unavailable"
            });
        }
        return res.json({
            success: true,
            ready: true,
            examDb: {
                driver: probe.driver,
                ok: true,
                latencyMs: probe.latencyMs
            }
        });
    } catch (error) {
        console.error("[readiness] Exam DB check failed:", error.code || error.message || "unknown error");
        return res.status(503).json({
            success: false,
            ready: false,
            message: "Exam database is temporarily unavailable"
        });
    }
});

// Capacity & telemetry probe (/metrics/capacity) — polled by Central Allocation Layer
app.get("/metrics/capacity", async (_req, res) => {
    const snapshot = await defaultTracker.collectSnapshot(checkExamDbProbe);
    const httpStatus = snapshot.healthyForAllocation ? 200 : 503;
    return res.status(httpStatus).json({
        success: snapshot.healthyForAllocation,
        ...snapshot
    });
});

// 404 handler
app.use((req, res) => {
    res.status(404).json({
        success: false,
        message: "Route not found"
    });
});

// Global error handler — must be registered last. Without this, an error
// passed to next(err) anywhere (e.g. a rejected CORS origin) falls through
// to Express's default handler, which can crash the whole process instead
// of just responding to the one bad request.
app.use((err, req, res, next) => {
    if (res.headersSent) {
        return next(err);
    }

    if (err.message === "Not allowed by CORS") {
        return res.status(403).json({
            success: false,
            message: "Origin not allowed"
        });
    }

    // The client went away mid-request (closed the tab, lost the network,
    // or a proxy cut a long upload). Not a server fault: no stack trace,
    // and usually nobody left to answer.
    if (["Request aborted", "Request closed", "Unexpected end of form"].includes(err.message)
        || err.type === "request.aborted" || err.code === "ECONNRESET") {
        console.warn(`Client disconnected during ${req.method} ${req.originalUrl} (${err.message})`);
        if (req.socket.destroyed) return;
        return res.status(400).json({
            success: false,
            message: "The upload was interrupted before it finished. Please try again."
        });
    }

    // Upload rejected by multer before reaching a controller (file over
    // the size limit, unexpected field name, ...) — a client error, not a
    // server one.
    if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
            return res.status(413).json({
                success: false,
                message: err.field === "video"
                    ? `The video is larger than the ${MOCK_VIDEO_MAX_MB} MB upload limit. Compress it (for example 720p H.264 MP4) and try again.`
                    : "The uploaded file is too large"
            });
        }
        return res.status(400).json({ success: false, message: "Invalid file upload" });
    }

    // Malformed JSON body / body over express.json()'s size limit.
    if (err.type === "entity.parse.failed" || err.type === "entity.too.large") {
        return res.status(err.status || 400).json({
            success: false,
            message: "Invalid request body"
        });
    }

    // Full detail stays in the server log; the client only ever gets a
    // generic message (no stack traces, SQL or config details).
    console.error("Unhandled error:", err);
    res.status(500).json({
        success: false,
        message: "Server error"
    });
});

// Start server (only when run directly — the security test suite in
// backend/test imports the app without binding a port).
if (require.main === module) {
    let stopExpiryWorker = null;
    let failoverMgr = null;
    let recordingRuntime = null;
    if (process.env.NODE_ENV !== "test") {
        stopExpiryWorker = require("./utils/attemptExpiry").startAttemptExpiryWorker();
        if (process.env.ENABLE_DB_FAILOVER === "true" || (IS_PRODUCTION && examSupabase.__isRdsDriver)) {
            try {
                const { getFailoverManager } = require("./database/DatabaseFailoverManager");
                failoverMgr = getFailoverManager();
                failoverMgr.initialize().catch((err) => {
                    console.warn("[FailoverManager] Async initialize error:", err.message);
                });
                failoverMgr.startHeartbeat(15000);
            } catch (err) {
                console.warn("[FailoverManager] Could not start heartbeat monitor:", err.message);
            }
        }
        if (String(process.env.RECORDING_ENABLED || "false") === "true") {
            try {
                recordingRuntime = require("./modules/recording/recording.service").getRecordingRuntime();
                recordingRuntime.start().catch((err) => {
                    const code = String(err?.code || "");
                    if (IS_PRODUCTION && (code.startsWith("RECORDING_S3_") || code.startsWith("EPHEMERAL_STAGING_") || code.startsWith("S3_STAGING_") || code.startsWith("RECORDING_DB_"))) {
                        console.error("[RecordingRuntime] Fatal production configuration error:", err.message);
                        process.exit(1);
                    }
                    console.warn("[RecordingRuntime] Startup warning:", err.message);
                });
            } catch (err) {
                const code = String(err?.code || "");
                if (IS_PRODUCTION && (code.startsWith("RECORDING_S3_") || code.startsWith("EPHEMERAL_STAGING_") || code.startsWith("S3_STAGING_") || code.startsWith("RECORDING_DB_"))) {
                    console.error("[RecordingRuntime] Fatal production configuration error:", err.message);
                    process.exit(1);
                }
                console.warn("[RecordingRuntime] Initialization skipped:", err.message);
            }
        }
    }
    const httpServer = http.createServer(app);
    initSocketServer(httpServer, { corsOrigin: corsOriginDelegate });
    const server = httpServer.listen(PORT, () => {
        console.log(`GTST+ Exam Portal backend listening on port ${PORT}`);
    });
    // Keep-alive timeout above reverse-proxy (Nginx) upstream defaults prevents 502 ECONNRESET races under load
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;

    let shuttingDown = false;
    const shutdown = async (signal) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`[shutdown] Received ${signal}, draining connections...`);
        if (stopExpiryWorker) stopExpiryWorker();
        if (recordingRuntime) {
            await recordingRuntime.stop().catch(() => {});
        }
        if (failoverMgr && typeof failoverMgr.stopHeartbeat === "function") failoverMgr.stopHeartbeat();
        await closeSocketServer().catch(() => {});
        await new Promise((resolve) => server.close(() => resolve()));
        await closeRdsPool().catch((err) => {
            console.error("[shutdown] Error closing RDS pool:", err.message || err);
        });
        await closeRecordingRdsPool().catch((err) => {
            console.error("[shutdown] Error closing Recording RDS pool:", err.message || err);
        });
        process.exit(0);
    };

    process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
    process.on("SIGINT", () => { void shutdown("SIGINT"); });
}

module.exports = app;
