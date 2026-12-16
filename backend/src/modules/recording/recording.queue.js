/**
 * Durable Upload Queue Processor for Exam Recording Segments.
 *
 * State machine:
 *   PENDING -> STAGED -> UPLOADING -> VERIFYING -> ARCHIVED
 *                                   -> RETRY_WAIT (exp backoff + jitter)
 *                                   -> REQUIRES_REVIEW (retry limit / fatal auth / read-only WebDAV)
 *                                   -> FAILED (terminal corruption)
 */
const os = require("node:os");
const { getStagingConfig } = require("./recording.s3Staging");
const { runWithDbActor } = require("../../database/dbActorContext");

function computeRetryDelayMs(retryCount, baseMs = 5000, maxMs = 600000) {
    const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, retryCount - 1)));
    const jitter = 0.8 + Math.random() * 0.4;
    return Math.min(maxMs, Math.round(exp * jitter));
}

class RecordingUploadQueue {
    constructor({
        repository,
        s3Staging,
        pikpakClient,
        metrics = null,
        workerId = `${os.hostname()}-q-${process.pid}`,
        concurrency = Number(process.env.PIKPAK_UPLOAD_CONCURRENCY || 3),
        retryLimit = Number(process.env.PIKPAK_RETRY_LIMIT || 10),
        pollIntervalMs = Number(process.env.RECORDING_QUEUE_POLL_MS || 5000),
        baseRetryMs = 5000,
        maxRetryMs = 600000
    }) {
        this.repo = repository;
        this.s3Staging = s3Staging;
        this.pikpak = pikpakClient;
        this.metrics = metrics;
        this.workerId = workerId;
        this.concurrency = Math.max(1, concurrency);
        this.retryLimit = Math.max(1, retryLimit);
        this.pollIntervalMs = Math.max(250, pollIntervalMs);
        this.baseRetryMs = baseRetryMs;
        this.maxRetryMs = maxRetryMs;
        this.timer = null;
        this.running = false;
        this.inFlight = new Set();
        this.draining = false;
    }

    async recoverAndStart() {
        await runWithDbActor({ role: "RECOVERY", actorId: this.workerId }, () =>
            this.repo.recoverStaleJobs().catch(() => 0)
        );
        if (this.timer) return;
        this.running = true;
        this.timer = setInterval(() => {
            void this.processPendingBatch();
        }, this.pollIntervalMs);
        if (typeof this.timer.unref === "function") {
            this.timer.unref();
        }
        void this.processPendingBatch();
    }

    async stop() {
        this.running = false;
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        if (this.inFlight.size > 0) {
            await Promise.allSettled(Array.from(this.inFlight));
        }
    }

    async enqueueStagedSegment(segmentInput) {
        const result = await this.repo.createSegmentAndEnqueueJob(
            segmentInput,
            "pikpak_webdav",
            this.retryLimit
        );
        if (this.metrics) this.metrics.recordSegmentStaged(segmentInput.fileSizeBytes || 0);
        if (this.running) {
            void this.processPendingBatch();
        }
        return result;
    }

    async processPendingBatch() {
        if (this.draining) return 0;
        const availableSlots = this.concurrency - this.inFlight.size;
        if (availableSlots <= 0) return 0;

        this.draining = true;
        let started = 0;
        try {
            return await runWithDbActor({ role: "WORKER", actorId: this.workerId }, async () => {
                const dueJobs = await this.repo.listDueUploadJobs(availableSlots);
                for (const job of dueJobs) {
                    if (this.inFlight.size >= this.concurrency) break;
                    const claimed = await this.repo.tryClaimJob(job.id, this.workerId);
                    if (!claimed) continue;

                    let lastResult = null;
                    const task = this.executeJob(claimed)
                        .then((res) => {
                            lastResult = res;
                            return res;
                        })
                        .catch(() => {})
                        .finally(() => {
                            this.inFlight.delete(task);
                            if (this.running && lastResult && lastResult.status === "ARCHIVED") {
                                setImmediate(() => { void this.processPendingBatch(); });
                            }
                        });
                    this.inFlight.add(task);
                    started += 1;
                }
                return started;
            });
        } catch (err) {
            console.warn("[recording.queue] Poll batch error:", err.message || err);
        } finally {
            this.draining = false;
        }
        return started;
    }

    async processAllAvailableNow() {
        return runWithDbActor({ role: "WORKER", actorId: this.workerId }, async () => {
            const processed = [];
            const attemptedIds = new Set();
            const batchSize = Math.max(24, this.concurrency * 4);
            for (let iter = 0; iter < 500; iter++) {
                const dueJobs = (await this.repo.listDueUploadJobs(batchSize)).filter(
                    (j) => !attemptedIds.has(j.id)
                );
                if (dueJobs.length === 0) break;
                for (const j of dueJobs) attemptedIds.add(j.id);

                for (let i = 0; i < dueJobs.length; i += this.concurrency) {
                    const slice = dueJobs.slice(i, i + this.concurrency);
                    const settled = await Promise.all(
                        slice.map(async (job) => {
                            const claimed = await this.repo.tryClaimJob(job.id, this.workerId);
                            if (!claimed) return null;
                            return this.executeJob(claimed);
                        })
                    );
                    processed.push(...settled.filter(Boolean));
                }
            }
            return processed;
        });
    }

    async executeJob(job) {
        return runWithDbActor(
            {
                role: "WORKER",
                actorId: this.workerId,
                ...(job?.candidate_id ? { candidateId: job.candidate_id } : {})
            },
            () => this.executeJobScoped(job)
        );
    }

    async executeJobScoped(job) {
        const startedAtMs = Date.now();
        const segment = await this.repo.getSegmentById(job.segment_id);
        if (!segment) {
            await this.repo.updateJobAndSegmentState(
                job.id,
                job.segment_id,
                {
                    status: "FAILED",
                    locked_by_worker: this.workerId,
                    locked_until: null,
                    last_error: "Segment metadata row missing"
                },
                { upload_status: "FAILED", last_error: "Segment metadata row missing" }
            );
            return { status: "FAILED", jobId: job.id };
        }

        // If remote archive verification already succeeded (duplicate job or post-delete crash recovery), promote idempotently
        if (segment.pikpak_verified_at && segment.pikpak_remote_path) {
            await this.repo.updateJobAndSegmentState(
                job.id,
                segment.id,
                {
                    status: "ARCHIVED",
                    locked_by_worker: this.workerId,
                    locked_until: null,
                    last_error: null,
                    completed_at: segment.pikpak_verified_at
                },
                { upload_status: "ARCHIVED", last_error: null },
                segment.recording_id
            );
            return { status: "ARCHIVED", duplicate: true, jobId: job.id };
        }

        try {
            if (!segment.s3_staging_key) {
                throw new Error("Segment missing ephemeral staging key");
            }
            let encBuf = null;
            try {
                encBuf = await this.s3Staging.getStagedSegment({
                    bucket: segment.s3_staging_bucket,
                    key: segment.s3_staging_key
                });
            } catch (stageErr) {
                // If crash occurred after upload+cleanup before final DB commit, verify remote copy directly
                if (segment.pikpak_remote_path) {
                    const remoteVerified = await this.pikpak
                        .verifyRemoteObject(
                            segment.pikpak_remote_path,
                            Number(segment.encrypted_size_bytes || 0),
                            segment.encrypted_sha256_checksum
                        )
                        .catch(() => null);
                    if (remoteVerified?.verified) {
                        const verifiedAt = new Date().toISOString();
                        await this.repo.updateJobAndSegmentState(
                            job.id,
                            segment.id,
                            { status: "ARCHIVED", locked_by_worker: this.workerId, locked_until: null, last_error: null, completed_at: verifiedAt },
                            { upload_status: "ARCHIVED", pikpak_verified_at: verifiedAt, last_error: null },
                            segment.recording_id
                        );
                        return { status: "ARCHIVED", recoveredFromRemote: true, jobId: job.id };
                    }
                }
                throw stageErr;
            }

            // Transition explicitly to VERIFYING before remote read-back check
            await this.repo.updateJobAndSegmentState(
                job.id,
                segment.id,
                { status: "VERIFYING", updated_at: new Date().toISOString() },
                { upload_status: "VERIFYING" }
            );

            const remotePath = segment.pikpak_remote_path;
            const trackDir = remotePath.slice(0, remotePath.lastIndexOf("/"));
            await this.pikpak.uploadEncryptedSegment({
                remotePath,
                trackDir,
                buffer: encBuf,
                expectedEncryptedSha256: segment.encrypted_sha256_checksum
            });

            const verifiedAt = new Date().toISOString();
            const stagingCfg = getStagingConfig();
            let s3DeletedAt = segment.s3_deleted_at || null;
            if (stagingCfg.deleteAfterArchive) {
                const delRes = await this.s3Staging
                    .deleteStagedSegment({
                        bucket: segment.s3_staging_bucket,
                        key: segment.s3_staging_key,
                        verifiedArchived: true,
                        pikpakVerifiedAt: verifiedAt
                    })
                    .catch(() => ({ deleted: false }));
                if (delRes?.deleted) {
                    s3DeletedAt = new Date().toISOString();
                }
            }

            await this.repo.updateJobAndSegmentState(
                job.id,
                segment.id,
                {
                    status: "ARCHIVED",
                    locked_by_worker: this.workerId,
                    locked_until: null,
                    last_error: null,
                    completed_at: verifiedAt
                },
                {
                    upload_status: "ARCHIVED",
                    pikpak_verified_at: verifiedAt,
                    s3_deleted_at: s3DeletedAt,
                    last_error: null
                },
                segment.recording_id
            );

            await this.repo.writeAuditLog({
                recordingId: segment.recording_id,
                segmentId: segment.id,
                examId: segment.exam_id,
                candidateId: segment.candidate_id,
                actorRole: "WORKER",
                actorId: this.workerId,
                actionType: "SEGMENT_ARCHIVED",
                details: { remotePath, sizeBytes: encBuf.length, s3Cleaned: Boolean(s3DeletedAt) }
            });

            if (this.metrics) {
                this.metrics.recordSegmentArchived(encBuf.length, Date.now() - startedAtMs);
            }
            return { status: "ARCHIVED", jobId: job.id, segmentId: segment.id };
        } catch (err) {
            const nextRetries = Number(job.retry_count || 0) + 1;
            const code = err?.code || "ARCHIVE_ERROR";
            const msg = String(err?.message || "Archive upload error").slice(0, 500);
            const isQuotaOrFatalPolicy =
                code === "PIKPAK_QUOTA_EXCEEDED" ||
                code === "PIKPAK_STORAGE_FULL" ||
                code === "WEBDAV_WRITE_UNSUPPORTED" ||
                code === "PIKPAK_AUTH_FAILED";
            const exhausted = nextRetries >= Number(job.max_retries || this.retryLimit);

            const nextStatus = exhausted || isQuotaOrFatalPolicy ? "REQUIRES_REVIEW" : "RETRY_WAIT";
            const nextRetryAt =
                nextStatus === "RETRY_WAIT"
                    ? new Date(Date.now() + computeRetryDelayMs(nextRetries, this.baseRetryMs, this.maxRetryMs)).toISOString()
                    : new Date(Date.now() + 3600_000).toISOString();

            await this.repo.updateJobAndSegmentState(
                job.id,
                segment.id,
                {
                    status: nextStatus,
                    retry_count: nextRetries,
                    last_error: `${code}: ${msg}`,
                    next_retry_at: nextRetryAt,
                    locked_by_worker: nextStatus === "RETRY_WAIT" ? null : this.workerId,
                    locked_until: null
                },
                {
                    upload_status: nextStatus,
                    retry_count: nextRetries,
                    last_error: `${code}: ${msg}`
                },
                segment.recording_id
            );

            await this.repo.writeAuditLog({
                recordingId: segment.recording_id,
                segmentId: segment.id,
                examId: segment.exam_id,
                candidateId: segment.candidate_id,
                actorRole: "WORKER",
                actorId: this.workerId,
                actionType: "SEGMENT_ARCHIVE_DEFERRED",
                details: { code, status: nextStatus, retryCount: nextRetries, retainedInEphemeralStaging: true }
            });

            if (this.metrics) {
                this.metrics.recordArchiveFailure(code);
            }
            return { status: nextStatus, code, jobId: job.id, error: msg };
        }
    }

    async retryJobManually(jobId, adminId) {
        return runWithDbActor({ role: "ADMIN", actorId: adminId }, async () => {
            const { data: job, error } = await this.repo.db
                .from("recording_upload_jobs")
                .select("*")
                .eq("id", jobId)
                .maybeSingle();
            if (error) throw error;
            if (!job) return null;

            const nowIso = new Date().toISOString();
            await this.repo.updateJobAndSegmentState(
                job.id,
                job.segment_id,
                {
                    status: "STAGED",
                    next_retry_at: nowIso,
                    locked_by_worker: null,
                    locked_until: null
                },
                { upload_status: "STAGED" },
                job.recording_id
            );
            await this.repo.writeAuditLog({
                recordingId: job.recording_id,
                segmentId: job.segment_id,
                examId: job.exam_id,
                candidateId: job.candidate_id,
                actorRole: "ADMIN",
                actorId: adminId,
                actionType: "ADMIN_RETRY_UPLOAD_JOB",
                details: { jobId }
            });
            return { retried: true, jobId };
        });
    }
}

module.exports = {
    RecordingUploadQueue,
    computeRetryDelayMs
};
