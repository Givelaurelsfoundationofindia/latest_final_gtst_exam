const express = require("express");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const studentAuth = require("../middleware/studentAuth");
const adminJwtAuth = require("../middleware/adminJwtAuth");
const { createInvigilationRecordingController } = require("../controllers/invigilationRecording.controller");

function createStudentRecordingRouter(controllerDeps = {}) {
    const router = express.Router();
    const ctrl = createInvigilationRecordingController(controllerDeps);

    const perStudentKey = (req) => req.student?.candidateId || ipKeyGenerator(req.ip);

    const startFinalizeLimiter = rateLimit({
        windowMs: 60 * 1000,
        limit: 20,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator: perStudentKey,
        message: { success: false, message: "Too many recording session requests. Please wait." }
    });

    const segmentLimiter = rateLimit({
        windowMs: 60 * 1000,
        limit: 40,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator: perStudentKey,
        message: { success: false, message: "Too many segment upload requests. Please slow down." }
    });

    const telemetryLimiter = rateLimit({
        windowMs: 60 * 1000,
        limit: 60,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator: perStudentKey,
        message: { success: false, message: "Too many recording heartbeat/event requests." }
    });

    router.use(studentAuth);

    router.post("/sessions/start", startFinalizeLimiter, ctrl.startRecordingSession);
    router.post("/sessions/:id/upload-url", segmentLimiter, ctrl.createSegmentUploadUrl);
    router.post("/sessions/:id/confirm-segment", segmentLimiter, ctrl.confirmSegmentUpload);
    router.post("/sessions/:id/heartbeat", telemetryLimiter, ctrl.recordSessionHeartbeat);
    router.post("/sessions/:id/finalize", startFinalizeLimiter, ctrl.finalizeRecordingSession);
    router.get("/sessions/:id/status", telemetryLimiter, ctrl.getRecordingSessionStatus);
    router.post("/sessions/:id/events", telemetryLimiter, ctrl.recordSessionEvent);

    return router;
}

function createAdminCameraRecordingRouter(controllerDeps = {}) {
    const router = express.Router();
    const ctrl = createInvigilationRecordingController(controllerDeps);

    const adminLimiter = rateLimit({
        windowMs: 60 * 1000,
        limit: 180,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator: (req) => req.admin?.id || ipKeyGenerator(req.ip),
        message: { success: false, message: "Too many recording review requests." }
    });

    router.use(adminJwtAuth, adminLimiter);

    router.get("/summary", ctrl.getAdminRecordingSummary);
    router.get("/", ctrl.listAdminRecordings);
    router.get("/:recordingSessionId", ctrl.getAdminRecordingDetail);
    router.get("/:recordingSessionId/segments/:segmentId/signed-url", ctrl.getAdminSegmentSignedUrl);

    return router;
}

module.exports = {
    studentRecordingRouter: createStudentRecordingRouter(),
    adminCameraRecordingRouter: createAdminCameraRecordingRouter(),
    createStudentRecordingRouter,
    createAdminCameraRecordingRouter
};
