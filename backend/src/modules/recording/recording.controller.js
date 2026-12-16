/**
 * Express Controller for Admin Recording Management & Secure Decrypted Playback.
 */
const { getRecordingRuntime } = require("./recording.service");
const { isUuid } = require("../../utils/validation");
const { runWithDbActor } = require("../../database/dbActorContext");
const { runWebdavCompatibilitySpike } = require("../../../scripts/pikpakWebdavSpike");

function withAdminActor(req, res, fn) {
    const adminId = req?.admin?.id ? String(req.admin.id).trim() : "";
    if (!isUuid(adminId)) {
        return res.status(401).json({ success: false, message: "Verified admin identity required" });
    }
    return runWithDbActor({ role: "ADMIN", actorId: adminId }, fn);
}

function createRecordingController(getRuntime = getRecordingRuntime) {
    const listRecordings = (req, res) =>
        withAdminActor(req, res, async () => {
            try {
                const runtime = getRuntime();
                const examId = req.query.examId ? String(req.query.examId).trim() : null;
                if (examId && !isUuid(examId)) {
                    return res.status(400).json({ success: false, message: "Invalid examId" });
                }
                const data = await runtime.repository.listRecordings({
                    examId,
                    search: String(req.query.search || ""),
                    status: String(req.query.status || ""),
                    page: Number(req.query.page || 1),
                    pageSize: Number(req.query.pageSize || 25)
                });
                return res.json({ success: true, ...data });
            } catch (err) {
                console.error("[recordings.list] error:", err.message || err);
                return res.status(500).json({ success: false, message: "Unable to list exam recordings" });
            }
        });

    const getHealth = (req, res) =>
        withAdminActor(req, res, async () => {
            try {
                const runtime = getRuntime();
                const report = await runtime.getHealthReport();
                return res.json({ success: true, ...report });
            } catch (err) {
                console.error("[recordings.health] error:", err.message || err);
                return res.status(500).json({ success: false, message: "Unable to fetch recording health" });
            }
        });

    const getQuota = (req, res) =>
        withAdminActor(req, res, async () => {
            try {
                const runtime = getRuntime();
                return res.json({
                    success: true,
                    quota: runtime.pikpakClient.getQuotaStatus(),
                    s3Staging: runtime.s3Staging.getTelemetry()
                });
            } catch (err) {
                return res.status(500).json({ success: false, message: err.message || "Unable to fetch quota status" });
            }
        });

    const getRecordingDetail = (req, res) =>
        withAdminActor(req, res, async () => {
            try {
                const runtime = getRuntime();
                const { recordingId } = req.params;
                if (!isUuid(recordingId)) {
                    return res.status(400).json({ success: false, message: "Invalid recordingId" });
                }
                const detail = await runtime.repository.getRecordingDetail(recordingId);
                if (!detail) {
                    return res.status(404).json({ success: false, message: "Recording session not found" });
                }
                await runtime.repository.writeAuditLog({
                    recordingId,
                    examId: detail.recording.exam_id,
                    candidateId: detail.recording.candidate_id,
                    actorRole: "ADMIN",
                    actorId: req.admin.id,
                    actionType: "ADMIN_VIEWED_RECORDING_METADATA"
                });
                return res.json({ success: true, ...detail });
            } catch (err) {
                console.error("[recordings.detail] error:", err.message || err);
                return res.status(500).json({ success: false, message: "Unable to load recording details" });
            }
        });

    const streamSegment = (req, res) =>
        withAdminActor(req, res, async () => {
            try {
                const runtime = getRuntime();
                const { segmentId } = req.params;
                if (!isUuid(segmentId)) {
                    return res.status(400).json({ success: false, message: "Invalid segmentId" });
                }
                const segment = await runtime.repository.getSegmentById(segmentId);
                if (!segment) {
                    return res.status(404).json({ success: false, message: "Recording segment not found" });
                }

                const plainBuf = await runtime.fetchDecryptedSegmentBuffer(segment);
                await runtime.repository.writeAuditLog({
                    recordingId: segment.recording_id,
                    segmentId: segment.id,
                    examId: segment.exam_id,
                    candidateId: segment.candidate_id,
                    actorRole: "ADMIN",
                    actorId: req.admin.id,
                    actionType: "ADMIN_PLAYED_SEGMENT",
                    details: { trackType: segment.track_type, sequence: segment.segment_sequence }
                });

                const total = plainBuf.length;
                const rangeHeader = req.headers.range;
                res.setHeader("Cache-Control", "no-store, private");
                res.setHeader("Accept-Ranges", "bytes");
                res.setHeader("Content-Type", "video/webm");

                if (rangeHeader) {
                    const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
                    if (m) {
                        const start = m[1] ? Number(m[1]) : 0;
                        const end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
                        if (start >= 0 && start <= end && end < total) {
                            const chunk = plainBuf.subarray(start, end + 1);
                            res.status(206);
                            res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
                            res.setHeader("Content-Length", String(chunk.length));
                            return res.end(chunk);
                        }
                    }
                    return res.status(416).setHeader("Content-Range", `bytes */${total}`).end();
                }

                res.status(200);
                res.setHeader("Content-Length", String(total));
                return res.end(plainBuf);
            } catch (err) {
                return res.status(err.status || 500).json({
                    success: false,
                    code: err.code || "STREAM_ERROR",
                    message: err.message || "Unable to stream recording segment"
                });
            }
        });

    const downloadSegment = (req, res) =>
        withAdminActor(req, res, async () => {
            try {
                const runtime = getRuntime();
                const { segmentId } = req.params;
                if (!isUuid(segmentId)) {
                    return res.status(400).json({ success: false, message: "Invalid segmentId" });
                }
                const segment = await runtime.repository.getSegmentById(segmentId);
                if (!segment) {
                    return res.status(404).json({ success: false, message: "Recording segment not found" });
                }

                const plainBuf = await runtime.fetchDecryptedSegmentBuffer(segment);
                await runtime.repository.writeAuditLog({
                    recordingId: segment.recording_id,
                    segmentId: segment.id,
                    examId: segment.exam_id,
                    candidateId: segment.candidate_id,
                    actorRole: "ADMIN",
                    actorId: req.admin.id,
                    actionType: "ADMIN_DOWNLOADED_SEGMENT",
                    details: { trackType: segment.track_type, sequence: segment.segment_sequence }
                });

                const filename = `rec-${segment.recording_id.slice(0, 8)}-${segment.track_type}-seg-${String(segment.segment_sequence).padStart(6, "0")}.webm`;
                res.setHeader("Cache-Control", "no-store, private");
                res.setHeader("Content-Type", "video/webm");
                res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
                res.setHeader("Content-Length", String(plainBuf.length));
                return res.end(plainBuf);
            } catch (err) {
                return res.status(err.status || 500).json({
                    success: false,
                    code: err.code || "DOWNLOAD_ERROR",
                    message: err.message || "Unable to download recording segment"
                });
            }
        });

    const retryUploadJob = (req, res) =>
        withAdminActor(req, res, async () => {
            try {
                const runtime = getRuntime();
                const { jobId } = req.params;
                if (!isUuid(jobId)) {
                    return res.status(400).json({ success: false, message: "Invalid jobId" });
                }
                const out = await runtime.queue.retryJobManually(jobId, req.admin.id);
                if (!out) {
                    return res.status(404).json({ success: false, message: "Upload job not found" });
                }
                void runtime.queue.processPendingBatch();
                return res.json({ success: true, ...out });
            } catch (err) {
                return res.status(500).json({ success: false, message: err.message || "Unable to retry upload job" });
            }
        });

    const rotateWebdavCredentials = (req, res) =>
        withAdminActor(req, res, async () => {
            try {
                const runtime = getRuntime();
                const { url, username, password, rootPath } = req.body || {};
                const status = runtime.pikpakClient.rotateCredentials({ url, username, password, rootPath });
                await runtime.repository.writeAuditLog({
                    actorRole: "ADMIN",
                    actorId: req.admin.id,
                    actionType: "ADMIN_ROTATED_WEBDAV_CREDENTIALS",
                    details: { rootPath: status.rootPath, configured: status.configured }
                });
                return res.json({ success: true, status });
            } catch (err) {
                return res.status(err.status || 400).json({
                    success: false,
                    code: err.code || "CREDENTIAL_ROTATION_FAILED",
                    message: err.message || "Unable to rotate WebDAV credentials"
                });
            }
        });

    const runWebdavSpike = (req, res) =>
        withAdminActor(req, res, async () => {
            try {
                const runtime = getRuntime();
                const cfg = runtime.pikpakClient.config;
                const out = await runWebdavCompatibilitySpike({
                    url: cfg.url,
                    username: cfg.username,
                    password: cfg.password,
                    rootPath: cfg.rootPath,
                    smallBytes: 64 * 1024,
                    largeBytes: 256 * 1024
                });
                await runtime.repository.writeAuditLog({
                    actorRole: "ADMIN",
                    actorId: req.admin.id,
                    actionType: "ADMIN_RAN_WEBDAV_SPIKE",
                    details: { writeSupported: out.writeSupported, throughputMbps: out.throughputMbps }
                });
                return res.json({ success: true, result: out });
            } catch (err) {
                return res.status(err.status || 422).json({
                    success: false,
                    code: err.code || "WEBDAV_SPIKE_FAILED",
                    message: err.message || "WebDAV compatibility spike failed",
                    details: err.details || null
                });
            }
        });

    return {
        listRecordings,
        getHealth,
        getQuota,
        getRecordingDetail,
        streamSegment,
        downloadSegment,
        retryUploadJob,
        rotateWebdavCredentials,
        runWebdavSpike
    };
}

module.exports = { createRecordingController };
