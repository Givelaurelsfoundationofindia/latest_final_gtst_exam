/**
 * Recording Subsystem Runtime Orchestrator & Decryption Retrieval Service.
 *
 * Manages singleton runtime for server startup as well as isolated factory
 * creation for automated tests and scaling benchmarks.
 */
const os = require("node:os");
const { RecordingRepository } = require("./recording.repository");
const { S3StagingStore } = require("./recording.s3Staging");
const { PikPakWebdavClient } = require("./recording.pikpak");
const { RecordingUploadQueue } = require("./recording.queue");
const { RecordingMetricsCollector } = require("./recording.metrics");
const { StudentRecordingWorker } = require("./recording.worker");
const { runStartupRecovery } = require("./recording.recovery");
const { buildRecordingHealthReport } = require("./recording.health");
const recordingCrypto = require("./recording.crypto");

let sharedRuntime = null;

function createRecordingRuntime(options = {}) {
    const runtimeWorkerId =
        options.workerId ||
        options.workerOptions?.workerId ||
        `${os.hostname()}-rec-${process.pid}`;
    const repository = options.repository || new RecordingRepository(options.db);
    const s3Staging = options.s3Staging || new S3StagingStore(options.s3Options);
    const pikpakClient = options.pikpakClient || new PikPakWebdavClient(options.pikpakOptions);
    const metrics = options.metrics || new RecordingMetricsCollector();
    const queue = options.queue || new RecordingUploadQueue({
        repository,
        s3Staging,
        pikpakClient,
        metrics,
        workerId: runtimeWorkerId,
        ...(options.queueOptions || {})
    });
    const worker = options.worker || new StudentRecordingWorker({
        repository,
        queue,
        s3Staging,
        pikpakClient,
        metrics,
        workerId: runtimeWorkerId,
        cloudflare: options.cloudflare,
        ...(options.workerOptions || {})
    });

    async function fetchDecryptedSegmentBuffer(segment) {
        if (!segment) throw new Error("Segment not found");
        let encryptedBuffer = null;

        // Try EC2 ephemeral staging first when object is still staged, otherwise download from PikPak permanent archive
        if (segment.s3_staging_key && !segment.s3_deleted_at && segment.s3_staged_at) {
            try {
                encryptedBuffer = await s3Staging.getStagedSegment({
                    bucket: segment.s3_staging_bucket,
                    key: segment.s3_staging_key
                });
            } catch {
                encryptedBuffer = null;
            }
        }
        if (!encryptedBuffer && segment.pikpak_remote_path && segment.pikpak_verified_at) {
            encryptedBuffer = await pikpakClient.downloadEncryptedSegment(segment.pikpak_remote_path);
        }
        if (!encryptedBuffer) {
            const err = new Error("Segment payload is not currently available in EC2 ephemeral staging or PikPak archive");
            err.code = "SEGMENT_PAYLOAD_UNAVAILABLE";
            err.status = 404;
            throw err;
        }

        return recordingCrypto.decryptBuffer(encryptedBuffer, segment, {
            aad: `${segment.recording_id}:${segment.track_type}:${segment.segment_sequence}`
        });
    }

    async function start() {
        s3Staging.assertValidConfiguration();
        if (
            String(process.env.NODE_ENV || "").trim().toLowerCase() === "production" &&
            options.verifyStagingOnStart !== false &&
            options.verifyS3OnStart !== false
        ) {
            await s3Staging.verifyPermissions();
        }
        const recov = await runStartupRecovery({ repository, queue, workerId: worker.workerId });
        metrics.workerRestartsRecovered += recov.recoveredJobs + recov.recoveredSessions;
        await queue.recoverAndStart();
        if (String(process.env.RECORDING_ENABLED || "false") === "true" || options.forceStartWorker) {
            worker.start();
        }
        return recov;
    }

    async function stop() {
        await worker.stop();
        await queue.stop();
    }

    return {
        repository,
        s3Staging,
        pikpakClient,
        metrics,
        queue,
        worker,
        fetchDecryptedSegmentBuffer,
        getHealthReport: () => buildRecordingHealthReport({ repository, s3Staging, pikpakClient, metrics, worker }),
        start,
        stop
    };
}

function getRecordingRuntime() {
    if (!sharedRuntime) {
        sharedRuntime = createRecordingRuntime();
    }
    return sharedRuntime;
}

module.exports = {
    createRecordingRuntime,
    getRecordingRuntime
};
