/**
 * Independent Server-Side Cloudflare Realtime SFU Recording Worker.
 *
 * Subscribes directly to student `camera`, optional `microphone`, and `screen`
 * tracks over Cloudflare Realtime Connection API using an isolated backend
 * `werift` RTCPeerConnection, completely independent of the admin dashboard.
 * Supports shard/worker partitioning so scaled workers never duplicate
 * student subscriptions.
 */
const os = require("node:os");
const crypto = require("node:crypto");
const { readFile } = require("node:fs/promises");
const { RTCPeerConnection, RTCRtpCodecParameters, defaultCodecs } = require("werift");
const defaultCloudflareRealtime = require("../../utils/cloudflareRealtime");
const { runWithDbActor } = require("../../database/dbActorContext");
const recordingCrypto = require("./recording.crypto");
const { buildOpaqueStagingKey } = require("./recording.s3Staging");
const { buildRemoteSegmentPaths } = require("./recording.pikpak");
const { TrackSegmentRecorder } = require("./recording.encoder");

function createSerialExecutor() {
    let tail = Promise.resolve();
    return function run(fn) {
        const next = tail.catch(() => {}).then(fn);
        tail = next.catch(() => {});
        return next;
    };
}

function waitForIce(pc, timeoutMs = 500) {
    if (pc.iceGatheringState === "complete") return Promise.resolve();
    return new Promise((resolve) => {
        let settled = false;
        const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        pc.iceGatheringStateChange?.subscribe?.((st) => {
            if (st === "complete") done();
        });
        pc.onicecandidate = (ev) => {
            if (!ev?.candidate) done();
        };
    });
}

function createSubscriberPeerConnection(iceServers) {
    const base = defaultCodecs();
    return new RTCPeerConnection({
        iceServers,
        bundlePolicy: "max-bundle",
        iceUseIpv6: false,
        codecs: {
            audio: base.audio,
            video: [
                ...base.video,
                new RTCRtpCodecParameters({
                    mimeType: "video/VP9",
                    clockRate: 90000,
                    rtcpFeedback: [
                        { type: "nack" },
                        { type: "nack", parameter: "pli" },
                        { type: "goog-remb" }
                    ]
                }),
                new RTCRtpCodecParameters({
                    mimeType: "video/H264",
                    clockRate: 90000,
                    parameters: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
                    rtcpFeedback: [
                        { type: "nack" },
                        { type: "nack", parameter: "pli" },
                        { type: "goog-remb" }
                    ]
                })
            ]
        }
    });
}

function ownsPartition(candidateId, workerIndex = 0, totalWorkers = 1) {
    if (totalWorkers <= 1) return true;
    const digest = crypto.createHash("sha256").update(String(candidateId || "")).digest();
    const bucket = digest.readUInt32BE(0) % totalWorkers;
    return bucket === workerIndex;
}

class StudentRecordingWorker {
    constructor({
        repository,
        queue,
        s3Staging,
        pikpakClient,
        metrics = null,
        cloudflare = defaultCloudflareRealtime,
        workerId = `${os.hostname()}-rec-${process.pid}`,
        workerIndex = Number(process.env.RECORDING_WORKER_INDEX || 0),
        totalWorkers = Number(process.env.RECORDING_WORKER_COUNT || 1),
        captureMic = String(process.env.RECORDING_CAPTURE_MICROPHONE || "true") === "true",
        segmentDurationMs = Number(process.env.RECORDING_SEGMENT_DURATION_MS || 60000),
        reconcileIntervalMs = Number(process.env.RECORDING_RECONCILE_MS || 8000)
    }) {
        this.repo = repository;
        this.queue = queue;
        this.s3Staging = s3Staging;
        this.pikpak = pikpakClient;
        this.metrics = metrics;
        this.cf = cloudflare;
        this.workerId = workerId;
        this.workerIndex = Math.max(0, workerIndex);
        this.totalWorkers = Math.max(1, totalWorkers);
        this.captureMic = captureMic;
        this.segmentDurationMs = segmentDurationMs;
        this.reconcileIntervalMs = Math.max(1500, reconcileIntervalMs);

        this.pipelines = new Map(); // key `${examId}:${candidateId}`
        this.running = false;
        this.timer = null;
        this.reconciling = false;
    }

    start() {
        if (this.timer) return;
        this.running = true;
        this.timer = setInterval(() => {
            void this.reconcileActiveStudents();
        }, this.reconcileIntervalMs);
        if (typeof this.timer.unref === "function") {
            this.timer.unref();
        }
        void this.reconcileActiveStudents();
    }

    async stop() {
        this.running = false;
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        const keys = Array.from(this.pipelines.keys());
        await Promise.allSettled(keys.map((k) => this.stopStudentPipeline(k, "COMPLETED")));
    }

    getStatus() {
        return {
            running: this.running,
            workerId: this.workerId,
            workerIndex: this.workerIndex,
            totalWorkers: this.totalWorkers,
            captureMic: this.captureMic,
            activeStudentCount: this.pipelines.size,
            segmentDurationMs: this.segmentDurationMs
        };
    }

    updateMetricsCounts() {
        if (this.metrics) {
            this.metrics.setPipelineCounts({
                activePipelines: this.pipelines.size,
                activeSfuSubscribers: Array.from(this.pipelines.values()).filter((p) => p.subSessions && p.subSessions.size > 0).length
            });
        }
    }

    async reconcileActiveStudents() {
        if (!this.running || this.reconciling || !this.cf.isCloudflareConfigured()) return;
        this.reconciling = true;
        try {
            await runWithDbActor({ role: "WORKER", actorId: this.workerId }, async () => {
                const { data: liveSessions, error } = await this.repo.db
                    .from("live_proctoring_sessions")
                    .select("*")
                    .in("connection_status", ["CONNECTED", "RECONNECTING"]);
                if (error) throw error;

                const activeKeys = new Set();
                for (const row of liveSessions || []) {
                    if (!ownsPartition(row.candidate_id, this.workerIndex, this.totalWorkers)) continue;
                    const sfu = row.browser_info?.sfu;
                    if (!sfu?.studentSessionId) continue;

                    const camPub = sfu.tracks?.camera;
                    const scrPub = sfu.tracks?.screen;
                    const hasAnyActiveTrack = Boolean((camPub?.active && camPub?.trackName) || (scrPub?.active && scrPub?.trackName));
                    if (!hasAnyActiveTrack) continue;

                    const key = `${row.exam_id}:${row.candidate_id}`;
                    activeKeys.add(key);
                    await this.syncStudentSession(row).catch((err) => {
                        console.warn(`[recording.worker] Sync warning for ${row.candidate_id}:`, err.message || err);
                    });
                }

                // Gracefully stop pipelines whose live session ended or disappeared
                for (const key of Array.from(this.pipelines.keys())) {
                    if (!activeKeys.has(key)) {
                        const p = this.pipelines.get(key);
                        // Verify DB status before closing in case query was transient
                        const { data: checkRow } = await this.repo.db
                            .from("live_proctoring_sessions")
                            .select("connection_status")
                            .eq("id", p.liveSessionId)
                            .maybeSingle();
                        if (!checkRow || checkRow.connection_status === "DISCONNECTED" || checkRow.connection_status === "FAILED") {
                            await this.stopStudentPipeline(key, "RECONNECTING");
                        }
                    }
                }
                this.updateMetricsCounts();
            });
        } catch (err) {
            console.warn("[recording.worker] Reconcile pass warning:", err.message || err);
        } finally {
            this.reconciling = false;
        }
    }

    async notifyStudentPublished(sessionRow) {
        if (!this.running || !sessionRow) return;
        if (!ownsPartition(sessionRow.candidate_id, this.workerIndex, this.totalWorkers)) return;
        await this.syncStudentSession(sessionRow).catch((err) => {
            console.warn(`[recording.worker] Live track notify warning (${sessionRow.candidate_id}):`, err.message || err);
        });
    }

    async syncStudentSession(liveSessionRow) {
        return runWithDbActor(
            { role: "WORKER", actorId: this.workerId, candidateId: liveSessionRow.candidate_id },
            () => this.syncStudentSessionScoped(liveSessionRow)
        );
    }

    async syncStudentSessionScoped(liveSessionRow) {
        const key = `${liveSessionRow.exam_id}:${liveSessionRow.candidate_id}`;
        const sfu = liveSessionRow.browser_info?.sfu || {};
        const studentSfuSessionId = sfu.studentSessionId;
        if (!studentSfuSessionId) return;

        let pipeline = this.pipelines.get(key);
        if (!pipeline) {
            // Lookup registration_id for metadata (opaque identifiers still used in storage keys)
            const { data: cand } = await this.repo.db
                .from("exam_candidates")
                .select("registration_id")
                .eq("id", liveSessionRow.candidate_id)
                .maybeSingle();

            const recRow = await this.repo.upsertRecordingSession({
                examId: liveSessionRow.exam_id,
                examSessionId: liveSessionRow.exam_session_id,
                liveSessionId: liveSessionRow.id,
                candidateId: liveSessionRow.candidate_id,
                studentRegistrationId: cand?.registration_id || null,
                workerId: this.workerId,
                studentSfuSessionId,
                shardId: process.env.SHARD_ID || null,
                status: "INITIALIZING"
            });

            pipeline = {
                key,
                recordingId: recRow.id,
                examId: liveSessionRow.exam_id,
                examSessionId: liveSessionRow.exam_session_id,
                liveSessionId: liveSessionRow.id,
                candidateId: liveSessionRow.candidate_id,
                registrationId: cand?.registration_id || null,
                studentSfuSessionId,
                serialize: createSerialExecutor(),
                subSessions: new Map(), // 'cam' | 'screen' -> { sfuSessionId, pc, groupSig }
                activeTracks: new Map(), // kind -> { sig, groupKey, track, transceiver, dbTrackId, mid }
                recorders: new Map() // 'camera' | 'screen' -> { recorder, trackSig }
            };
            this.pipelines.set(key, pipeline);
            this.updateMetricsCounts();
        }

        await pipeline.serialize(async () => {
            const latestSfu = liveSessionRow.browser_info?.sfu || {};
            const curStudentSess = latestSfu.studentSessionId;
            if (!curStudentSess) return;

            // If student created a new SFU session after reconnect, tear down old subscriber peers cleanly
            if (pipeline.studentSfuSessionId !== curStudentSess) {
                await this.teardownPeerAndRecorders(pipeline, "student_session_reconnected");
                pipeline.studentSfuSessionId = curStudentSess;
                await this.repo.incrementSessionGap(pipeline.recordingId, "Student SFU session rotated; resuming recording");
            }

            // Use independent single-shot WebRTC subscriber sessions for 'cam' (camera+mic) and 'screen'
            // so delayed screen share or track replacement never depends on multi-offer werift renegotiation.
            const groupDefs = [
                { groupKey: "cam", kinds: this.captureMic ? ["camera", "microphone"] : ["camera"] },
                { groupKey: "screen", kinds: ["screen"] }
            ];

            for (const { groupKey, kinds } of groupDefs) {
                const desiredSpecs = [];
                for (const kind of kinds) {
                    const pub = latestSfu.tracks?.[kind];
                    if (pub?.active && pub?.trackName) {
                        desiredSpecs.push({
                            kind,
                            groupKey,
                            trackName: pub.trackName,
                            sig: `${curStudentSess}:${pub.trackName}:${pub.publishedAt || "1"}`
                        });
                    }
                }
                const desiredGroupSig = desiredSpecs.map((s) => `${s.kind}:${s.sig}`).join("|");
                const existingSub = pipeline.subSessions.get(groupKey);
                const allKindsBound = desiredSpecs.every((s) => pipeline.activeTracks.has(s.kind));
                const peerBroken = existingSub?.pc && ["failed", "closed"].includes(existingSub.pc.connectionState);

                if (desiredSpecs.length === 0) {
                    if (existingSub) {
                        await this.teardownGroupSubscriber(pipeline, groupKey, "track_ended");
                    }
                    continue;
                }

                if (existingSub && existingSub.groupSig === desiredGroupSig && allKindsBound && !peerBroken) {
                    continue;
                }

                if (existingSub) {
                    await this.teardownGroupSubscriber(pipeline, groupKey, peerBroken ? "peer_disconnected" : "track_replaced");
                }

                const cfSess = await this.cf.createSession({
                    correlationId: `rec:${pipeline.recordingId}:${groupKey}:${crypto.randomUUID().slice(0, 8)}`
                });
                const iceServers = await this.cf.getIceServersConfig({
                    customIdentifier: `rec:${this.workerId}`
                });
                const pc = createSubscriberPeerConnection(iceServers);
                const subSess = { sfuSessionId: cfSess.sessionId, pc, groupSig: desiredGroupSig };

                try {
                    const boundCount = await this.subscribePipelineTracks(subSess, pipeline, curStudentSess, desiredSpecs);
                    if (boundCount === 0) {
                        throw new Error(`No ${groupKey} tracks bound from Cloudflare SFU`);
                    }
                    pipeline.subSessions.set(groupKey, subSess);
                } catch (subErr) {
                    try { pc.close(); } catch {}
                    await this.cf.closeSessionTracks({ sessionId: cfSess.sessionId, force: true }).catch(() => {});
                    const msg = String(subErr?.message || subErr || "");
                    if (/disconnected|not connected|session|no .* tracks/i.test(msg) && this.running) {
                        const t = setTimeout(() => {
                            if (this.running) void this.reconcileActiveStudents();
                        }, 1500);
                        if (typeof t.unref === "function") t.unref();
                    }
                    console.warn(`[recording.worker] ${groupKey} subscribe retry pending (${pipeline.candidateId}): ${msg}`);
                }
            }

            const primarySubId =
                pipeline.subSessions.get("cam")?.sfuSessionId ||
                pipeline.subSessions.get("screen")?.sfuSessionId ||
                null;
            await this.repo.updateRecordingSession(pipeline.recordingId, {
                recorder_sfu_session_id: primarySubId,
                student_sfu_session_id: curStudentSess,
                status: "RECORDING"
            });

            await this.ensureRecordersForPipeline(pipeline);
            this.updateMetricsCounts();
        });
    }

    async teardownGroupSubscriber(pipeline, groupKey, reason) {
        const recKey = groupKey === "cam" ? "camera" : "screen";
        const existingRec = pipeline.recorders.get(recKey);
        if (existingRec) {
            pipeline.recorders.delete(recKey);
            await existingRec.recorder.stop().catch(() => {});
        }
        const kindsToClear = groupKey === "cam" ? ["camera", "microphone"] : ["screen"];
        for (const kind of kindsToClear) {
            const entry = pipeline.activeTracks.get(kind);
            if (entry) {
                if (entry.dbTrackId) {
                    await this.repo.markTrackEnded(entry.dbTrackId, {
                        status: reason === "track_replaced" ? "REPLACED" : "ENDED",
                        replacementReason: reason
                    }).catch(() => {});
                }
                pipeline.activeTracks.delete(kind);
            }
        }
        const subSess = pipeline.subSessions.get(groupKey);
        if (subSess) {
            pipeline.subSessions.delete(groupKey);
            if (subSess.pc) {
                try { subSess.pc.close(); } catch {}
            }
            if (subSess.sfuSessionId) {
                await this.cf.closeSessionTracks({ sessionId: subSess.sfuSessionId, force: true }).catch(() => {});
            }
        }
    }

    async subscribePipelineTracks(subSess, pipeline, studentSessionId, trackSpecs) {
        const pc = subSess.pc;
        const subRes = await this.cf.subscribeRemoteTracks({
            sessionId: subSess.sfuSessionId,
            tracks: trackSpecs.map((t) => ({
                location: "remote",
                sessionId: studentSessionId,
                trackName: t.trackName
            }))
        });

        const midToSpec = new Map();
        for (const ret of subRes?.tracks || []) {
            if (ret.errorCode || ret.mid === undefined || ret.mid === null) {
                console.warn(
                    `[recording.worker] Track subscribe notice (${pipeline.candidateId}): track=${ret.trackName} err=${ret.errorCode || "missing_mid"} ${ret.errorDescription || ""}`
                );
                continue;
            }
            const spec = trackSpecs.find((s) => s.trackName === ret.trackName);
            if (spec) midToSpec.set(String(ret.mid), spec);
        }

        const newlyBound = [];
        pc.ontrack = (ev) => {
            const mid = ev.transceiver?.mid !== undefined && ev.transceiver?.mid !== null
                ? String(ev.transceiver.mid)
                : null;
            const spec = mid ? midToSpec.get(mid) : null;
            if (spec) {
                newlyBound.push({ spec, mid, track: ev.track, transceiver: ev.transceiver });
            }
        };

        if (subRes?.sessionDescription?.sdp) {
            await pc.setRemoteDescription(subRes.sessionDescription);
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            await waitForIce(pc, 500);
            const finalDesc = pc.localDescription || answer;
            await this.cf.renegotiateSession({
                sessionId: subSess.sfuSessionId,
                sessionDescription: { type: finalDesc.type, sdp: finalDesc.sdp }
            });
        }

        const waitDeadline = Date.now() + 12000;
        while (pc.connectionState !== "connected" && Date.now() < waitDeadline) {
            await new Promise((r) => setTimeout(r, 120));
        }

        for (const item of newlyBound) {
            const dbTrack = await this.repo.createTrackRecord({
                recordingId: pipeline.recordingId,
                examId: pipeline.examId,
                candidateId: pipeline.candidateId,
                examSessionId: pipeline.examSessionId,
                trackType: item.spec.kind,
                sfuTrackName: item.spec.trackName,
                publisherSessionId: studentSessionId,
                subscriberSessionId: subSess.sfuSessionId,
                subscriberMid: item.mid,
                codec: item.track.codec?.name || null,
                status: "ACTIVE"
            });
            pipeline.activeTracks.set(item.spec.kind, {
                sig: item.spec.sig,
                groupKey: item.spec.groupKey,
                track: item.track,
                transceiver: item.transceiver,
                mid: item.mid,
                dbTrackId: dbTrack.id
            });
        }
        return newlyBound.length;
    }

    async ensureRecordersForPipeline(pipeline) {
        const camEntry = pipeline.activeTracks.get("camera");
        const micEntry = pipeline.activeTracks.get("microphone");
        const scrEntry = pipeline.activeTracks.get("screen");

        // Camera (+ optional Mic) independent pipeline
        if (camEntry) {
            const desiredSig = `${camEntry.sig}|${micEntry?.sig || "nomic"}`;
            const existing = pipeline.recorders.get("camera");
            if (!existing || existing.trackSig !== desiredSig) {
                if (existing) await existing.recorder.stop();
                const seqStart = await this.repo.nextSegmentSequence(pipeline.recordingId, "camera");
                const rec = new TrackSegmentRecorder({
                    recordingId: pipeline.recordingId,
                    trackType: "camera",
                    tracks: micEntry ? [camEntry.track, micEntry.track] : [camEntry.track],
                    transceivers: [camEntry.transceiver],
                    width: 640,
                    height: 480,
                    segmentDurationMs: this.segmentDurationMs,
                    initialSequence: seqStart,
                    onSegmentReady: (segMeta) => this.handleSegmentReady(pipeline, camEntry.dbTrackId, segMeta),
                    onGapOrError: (err) => {
                        void runWithDbActor(
                            { role: "WORKER", actorId: this.workerId, candidateId: pipeline.candidateId },
                            () => this.repo.incrementSessionGap(pipeline.recordingId, err?.message || "Camera segment gap")
                        ).catch(() => {});
                    }
                });
                await rec.start();
                pipeline.recorders.set("camera", { recorder: rec, trackSig: desiredSig });
            }
        }

        // Screen standalone independent pipeline
        if (scrEntry) {
            const existing = pipeline.recorders.get("screen");
            if (!existing || existing.trackSig !== scrEntry.sig) {
                if (existing) await existing.recorder.stop();
                const seqStart = await this.repo.nextSegmentSequence(pipeline.recordingId, "screen");
                const rec = new TrackSegmentRecorder({
                    recordingId: pipeline.recordingId,
                    trackType: "screen",
                    tracks: [scrEntry.track],
                    transceivers: [scrEntry.transceiver],
                    width: 1280,
                    height: 720,
                    segmentDurationMs: this.segmentDurationMs,
                    initialSequence: seqStart,
                    onSegmentReady: (segMeta) => this.handleSegmentReady(pipeline, scrEntry.dbTrackId, segMeta),
                    onGapOrError: (err) => {
                        void runWithDbActor(
                            { role: "WORKER", actorId: this.workerId, candidateId: pipeline.candidateId },
                            () => this.repo.incrementSessionGap(pipeline.recordingId, err?.message || "Screen segment gap")
                        ).catch(() => {});
                    }
                });
                await rec.start();
                pipeline.recorders.set("screen", { recorder: rec, trackSig: scrEntry.sig });
            }
        }

        await this.repo.updateRecordingSession(pipeline.recordingId, {
            status: "RECORDING",
            camera_status: camEntry ? "RECORDING" : "STOPPED",
            screen_status: scrEntry ? "RECORDING" : "STOPPED",
            mic_captured: Boolean(micEntry)
        });
    }

    async handleSegmentReady(pipeline, dbTrackId, segMeta) {
        return runWithDbActor(
            { role: "WORKER", actorId: this.workerId, candidateId: pipeline.candidateId },
            () => this.handleSegmentReadyScoped(pipeline, dbTrackId, segMeta)
        );
    }

    async handleSegmentReadyScoped(pipeline, dbTrackId, segMeta) {
        if (this.metrics) {
            this.metrics.recordSegmentCaptured(segMeta.fileSizeBytes, segMeta.durationMs);
        }
        const plainBuf = await readFile(segMeta.filePath);
        const encRes = await recordingCrypto.encryptBuffer(plainBuf, {
            aad: `${pipeline.recordingId}:${segMeta.trackType}:${segMeta.segmentSequence}`
        });

        const segmentId = crypto.randomUUID();
        const s3Key = buildOpaqueStagingKey({
            startedAt: segMeta.startedAt,
            examId: pipeline.examId,
            recordingId: pipeline.recordingId,
            trackType: segMeta.trackType,
            segmentSequence: segMeta.segmentSequence,
            segmentId
        });

        const pikpakCfg = this.pikpak.config;
        const remotePaths = buildRemoteSegmentPaths({
            rootPath: pikpakCfg.rootPath,
            startedAt: segMeta.startedAt,
            examId: pipeline.examId,
            examSessionId: pipeline.examSessionId,
            candidateId: pipeline.candidateId,
            registrationId: pipeline.registrationId,
            trackType: segMeta.trackType,
            segmentSequence: segMeta.segmentSequence,
            encrypted: true,
            folderMode: pikpakCfg.folderMode
        });

        let bucket = null;
        let stagedAt = null;
        let initialStatus = "PENDING";
        let stagingErrMsg = null;

        try {
            const staged = await this.s3Staging.putStagedSegment({
                key: s3Key,
                buffer: encRes.encryptedBuffer,
                metadata: {
                    sha256Checksum: encRes.metadata.sha256Checksum,
                    encryptedSha256Checksum: encRes.metadata.encryptedSha256Checksum,
                    segmentId
                }
            });
            bucket = staged.bucket;
            stagedAt = new Date().toISOString();
            initialStatus = "STAGED";
        } catch (stageErr) {
            const errCode = stageErr?.code === "EPHEMERAL_DISK_PRESSURE" ? "EPHEMERAL_DISK_PRESSURE" : "EPHEMERAL_STAGING_UNAVAILABLE";
            stagingErrMsg = `${errCode}: ${stageErr.message || "staging error"}`;
            initialStatus = "RETRY_WAIT";
        }

        await this.queue.enqueueStagedSegment({
            id: segmentId,
            recordingId: pipeline.recordingId,
            trackRecordId: dbTrackId,
            examId: pipeline.examId,
            examSessionId: pipeline.examSessionId,
            candidateId: pipeline.candidateId,
            trackType: segMeta.trackType,
            segmentSequence: segMeta.segmentSequence,
            startedAt: segMeta.startedAt,
            endedAt: segMeta.endedAt,
            durationMs: segMeta.durationMs,
            codecInfo: segMeta.codecInfo,
            fileSizeBytes: encRes.metadata.fileSizeBytes,
            encryptedSizeBytes: encRes.metadata.encryptedSizeBytes,
            sha256Checksum: encRes.metadata.sha256Checksum,
            encryptedSha256Checksum: encRes.metadata.encryptedSha256Checksum,
            encryptionAlgorithm: encRes.metadata.encryptionAlgorithm,
            kmsKeyId: encRes.metadata.kmsKeyId,
            wrappedDataKey: encRes.metadata.wrappedDataKey,
            ivB64: encRes.metadata.ivB64,
            authTagB64: encRes.metadata.authTagB64,
            s3StagingKey: s3Key,
            s3StagingBucket: bucket,
            s3StagedAt: stagedAt,
            pikpakRemotePath: remotePaths.remotePath,
            uploadStatus: initialStatus,
            lastError: stagingErrMsg
        });
    }

    async teardownPeerAndRecorders(pipeline, reason) {
        for (const [k, entry] of pipeline.recorders.entries()) {
            pipeline.recorders.delete(k);
            await entry.recorder.stop().catch(() => {});
        }
        for (const entry of pipeline.activeTracks.values()) {
            if (entry.dbTrackId) {
                await this.repo.markTrackEnded(entry.dbTrackId, { status: "ENDED", replacementReason: reason }).catch(() => {});
            }
        }
        pipeline.activeTracks.clear();
        for (const subSess of pipeline.subSessions?.values?.() || []) {
            if (subSess.pc) {
                try { subSess.pc.close(); } catch {}
            }
            if (subSess.sfuSessionId) {
                await this.cf.closeSessionTracks({ sessionId: subSess.sfuSessionId, force: true }).catch(() => {});
            }
        }
        pipeline.subSessions?.clear?.();
    }

    async stopStudentPipeline(key, nextSessionStatus = "COMPLETED") {
        const pipeline = this.pipelines.get(key);
        if (!pipeline) return;
        this.pipelines.delete(key);
        await pipeline.serialize(() =>
            runWithDbActor(
                { role: "WORKER", actorId: this.workerId, candidateId: pipeline.candidateId },
                async () => {
                    await this.teardownPeerAndRecorders(pipeline, `pipeline_${nextSessionStatus.toLowerCase()}`);
                    await this.repo.updateRecordingSession(pipeline.recordingId, {
                        status: nextSessionStatus,
                        camera_status: "STOPPED",
                        screen_status: "STOPPED",
                        ...(nextSessionStatus === "COMPLETED" ? { ended_at: new Date().toISOString() } : {})
                    }).catch(() => {});
                }
            )
        );
        this.updateMetricsCounts();
    }
}

module.exports = {
    StudentRecordingWorker,
    createSubscriberPeerConnection,
    ownsPartition
};
