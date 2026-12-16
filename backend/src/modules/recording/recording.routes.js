/**
 * Admin-Only Express Router for Independent Exam Recording Management.
 */
const express = require("express");
const adminJwtAuth = require("../../middleware/adminJwtAuth");
const { createRecordingController } = require("./recording.controller");

function createRecordingRouter(getRuntime) {
    const router = express.Router();
    const ctrl = createRecordingController(getRuntime);

    router.use(adminJwtAuth);

    router.get("/", ctrl.listRecordings);
    router.get("/health", ctrl.getHealth);
    router.get("/quota", ctrl.getQuota);
    router.get("/:recordingId", ctrl.getRecordingDetail);
    router.get("/segments/:segmentId/stream", ctrl.streamSegment);
    router.get("/segments/:segmentId/download", ctrl.downloadSegment);
    router.post("/jobs/:jobId/retry", ctrl.retryUploadJob);
    router.post("/credentials/rotate", ctrl.rotateWebdavCredentials);
    router.post("/spike/webdav", ctrl.runWebdavSpike);

    return router;
}

module.exports = createRecordingRouter();
module.exports.createRecordingRouter = createRecordingRouter;
