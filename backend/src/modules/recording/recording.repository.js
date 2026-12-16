/**
 * Recording Metadata & Durable Queue Repository.
 *
 * Operates against PostgreSQL (via examSupabase adapter / RDS) and
 * test memorySupabase seamlessly without touching exam_answers or exam_sessions.
 */
const crypto = require("node:crypto");
const { getRecordingDb } = require("../../config/recordingDb");
const { runWithDbActor } = require("../../database/dbActorContext");

class RecordingRepository {
    constructor(db = null) {
        this.db = db || getRecordingDb();
    }

    async upsertRecordingSession({
        examId,
        examSessionId = null,
        liveSessionId = null,
        candidateId,
        studentRegistrationId = null,
        workerId,
        recorderSfuSessionId = null,
        studentSfuSessionId = null,
        shardId = null,
        status = "RECORDING",
        cameraStatus = "IDLE",
        screenStatus = "IDLE",
        micCaptured = false
    }) {
        const now = new Date().toISOString();
        const { data: existing, error: selErr } = await this.db
            .from("exam_recording_sessions")
            .select("*")
            .eq("exam_id", examId)
            .eq("candidate_id", candidateId)
            .maybeSingle();
        if (selErr) throw selErr;

        if (existing) {
            const { data: updated, error: updErr } = await this.db
                .from("exam_recording_sessions")
                .update({
                    exam_session_id: examSessionId || existing.exam_session_id,
                    live_session_id: liveSessionId || existing.live_session_id,
                    student_registration_id: studentRegistrationId || existing.student_registration_id,
                    worker_id: workerId || existing.worker_id,
                    recorder_sfu_session_id: recorderSfuSessionId || existing.recorder_sfu_session_id,
                    student_sfu_session_id: studentSfuSessionId || existing.student_sfu_session_id,
                    shard_id: shardId || existing.shard_id,
                    status,
                    camera_status: cameraStatus,
                    screen_status: screenStatus,
                    mic_captured: Boolean(micCaptured || existing.mic_captured),
                    last_heartbeat_at: now,
                    updated_at: now
                })
                .eq("id", existing.id)
                .select()
                .single();
            if (updErr) throw updErr;
            return updated;
        }

        const { data: inserted, error: insErr } = await this.db
            .from("exam_recording_sessions")
            .insert({
                id: crypto.randomUUID(),
                exam_id: examId,
                exam_session_id: examSessionId,
                live_session_id: liveSessionId,
                candidate_id: candidateId,
                student_registration_id: studentRegistrationId,
                worker_id: workerId,
                recorder_sfu_session_id: recorderSfuSessionId,
                student_sfu_session_id: studentSfuSessionId,
                shard_id: shardId,
                status,
                camera_status: cameraStatus,
                screen_status: screenStatus,
                mic_captured: Boolean(micCaptured),
                total_duration_ms: 0,
                total_segments: 0,
                archived_segments: 0,
                pending_segments: 0,
                failed_segments: 0,
                gap_count: 0,
                total_bytes: 0,
                started_at: now,
                last_heartbeat_at: now,
                created_at: now,
                updated_at: now
            })
            .select()
            .single();
        if (insErr) throw insErr;
        return inserted;
    }

    async updateRecordingSession(recordingId, patch) {
        const now = new Date().toISOString();
        const { data, error } = await this.db
            .from("exam_recording_sessions")
            .update({ ...patch, updated_at: now })
            .eq("id", recordingId)
            .select()
            .maybeSingle();
        if (error) throw error;
        return data;
    }

    async incrementSessionGap(recordingId, lastError = null) {
        const { data: rec } = await this.db
            .from("exam_recording_sessions")
            .select("gap_count")
            .eq("id", recordingId)
            .maybeSingle();
        if (!rec) return null;
        return this.updateRecordingSession(recordingId, {
            gap_count: Number(rec.gap_count || 0) + 1,
            ...(lastError ? { last_error: String(lastError).slice(0, 500) } : {})
        });
    }

    async refreshSessionCounters(recordingId) {
        const { data: segs, error } = await this.db
            .from("exam_recording_segments")
            .select("duration_ms, file_size_bytes, upload_status, track_type")
            .eq("recording_id", recordingId);
        if (error) throw error;
        const rows = segs || [];
        let camMs = 0;
        let scrMs = 0;
        let bytes = 0;
        let archived = 0;
        let pending = 0;
        let failed = 0;
        for (const r of rows) {
            const dur = Number(r.duration_ms || 0);
            if (r.track_type === "camera") camMs += dur;
            else scrMs += dur;
            bytes += Number(r.file_size_bytes || 0);
            if (r.upload_status === "ARCHIVED") archived += 1;
            else if (r.upload_status === "FAILED" || r.upload_status === "REQUIRES_REVIEW") failed += 1;
            else pending += 1;
        }
        return this.updateRecordingSession(recordingId, {
            total_duration_ms: Math.max(camMs, scrMs),
            total_segments: rows.length,
            archived_segments: archived,
            pending_segments: pending,
            failed_segments: failed,
            total_bytes: bytes
        });
    }

    async createTrackRecord({
        recordingId,
        examId,
        candidateId,
        examSessionId = null,
        trackType,
        sfuTrackName,
        publisherSessionId,
        subscriberSessionId = null,
        subscriberMid = null,
        codec = null,
        mimeType = "video/webm",
        width = null,
        height = null,
        sampleRate = null,
        status = "ACTIVE"
    }) {
        const now = new Date().toISOString();
        const { data, error } = await this.db
            .from("exam_recording_tracks")
            .insert({
                id: crypto.randomUUID(),
                recording_id: recordingId,
                exam_id: examId,
                candidate_id: candidateId,
                exam_session_id: examSessionId,
                track_type: trackType,
                sfu_track_name: sfuTrackName,
                publisher_session_id: publisherSessionId,
                subscriber_session_id: subscriberSessionId,
                subscriber_mid: subscriberMid,
                codec,
                mime_type: mimeType,
                width,
                height,
                sample_rate: sampleRate,
                status,
                started_at: now,
                created_at: now,
                updated_at: now
            })
            .select()
            .single();
        if (error) throw error;
        return data;
    }

    async markTrackEnded(trackId, { status = "ENDED", replacementReason = null } = {}) {
        const now = new Date().toISOString();
        const { data, error } = await this.db
            .from("exam_recording_tracks")
            .update({
                status,
                ended_at: now,
                replacement_reason: replacementReason,
                updated_at: now
            })
            .eq("id", trackId)
            .select()
            .maybeSingle();
        if (error) throw error;
        return data;
    }

    async nextSegmentSequence(recordingId, trackType) {
        const { data, error } = await this.db
            .from("exam_recording_segments")
            .select("segment_sequence")
            .eq("recording_id", recordingId)
            .eq("track_type", trackType)
            .order("segment_sequence", { ascending: false })
            .limit(1);
        if (error) throw error;
        const top = data && data[0] ? Number(data[0].segment_sequence || 0) : 0;
        return top + 1;
    }

    async createSegmentAndEnqueueJob(segmentInput, storageDestination = "pikpak_webdav", maxRetries = 10) {
        const now = new Date().toISOString();
        const segId = segmentInput.id || crypto.randomUUID();
        const { data: segment, error: segErr } = await this.db
            .from("exam_recording_segments")
            .insert({
                id: segId,
                recording_id: segmentInput.recordingId,
                track_record_id: segmentInput.trackRecordId || null,
                exam_id: segmentInput.examId,
                exam_session_id: segmentInput.examSessionId || null,
                candidate_id: segmentInput.candidateId,
                track_type: segmentInput.trackType,
                segment_sequence: segmentInput.segmentSequence,
                started_at: segmentInput.startedAt,
                ended_at: segmentInput.endedAt,
                duration_ms: Number(segmentInput.durationMs || 0),
                codec_info: segmentInput.codecInfo || null,
                file_size_bytes: Number(segmentInput.fileSizeBytes || 0),
                encrypted_size_bytes: Number(segmentInput.encryptedSizeBytes || 0),
                sha256_checksum: segmentInput.sha256Checksum || null,
                encrypted_sha256_checksum: segmentInput.encryptedSha256Checksum || null,
                encryption_algorithm: segmentInput.encryptionAlgorithm || "AES-256-GCM",
                kms_key_id: segmentInput.kmsKeyId || null,
                wrapped_data_key: segmentInput.wrappedDataKey || null,
                iv_b64: segmentInput.ivB64 || null,
                auth_tag_b64: segmentInput.authTagB64 || null,
                s3_staging_key: segmentInput.s3StagingKey || null,
                s3_staging_bucket: segmentInput.s3StagingBucket || null,
                s3_staged_at: segmentInput.s3StagedAt || null,
                pikpak_remote_path: segmentInput.pikpakRemotePath || null,
                upload_status: segmentInput.uploadStatus || "STAGED",
                retry_count: 0,
                last_error: segmentInput.lastError || null,
                retention_until: segmentInput.retentionUntil || null,
                created_at: now,
                updated_at: now
            })
            .select()
            .single();
        if (segErr) throw segErr;

        const job = await this.enqueueUploadJobIdempotent({
            recordingId: segment.recording_id,
            segmentId: segment.id,
            candidateId: segment.candidate_id,
            examId: segment.exam_id,
            examSessionId: segment.exam_session_id,
            storageDestination,
            initialStatus: segment.upload_status,
            maxRetries
        });

        await this.refreshSessionCounters(segment.recording_id);
        return { segment, job };
    }

    async enqueueUploadJobIdempotent({
        recordingId,
        segmentId,
        candidateId,
        examId,
        examSessionId = null,
        storageDestination = "pikpak_webdav",
        initialStatus = "STAGED",
        maxRetries = 10
    }) {
        const idempotencyKey = `seg:${segmentId}:${storageDestination}`;
        const { data: existing, error: findErr } = await this.db
            .from("recording_upload_jobs")
            .select("*")
            .eq("idempotency_key", idempotencyKey)
            .maybeSingle();
        if (findErr) throw findErr;
        if (existing) {
            return { ...existing, duplicate: true };
        }

        const now = new Date().toISOString();
        const { data: inserted, error: insErr } = await this.db
            .from("recording_upload_jobs")
            .insert({
                id: crypto.randomUUID(),
                recording_id: recordingId,
                segment_id: segmentId,
                candidate_id: candidateId,
                exam_id: examId,
                exam_session_id: examSessionId,
                storage_destination: storageDestination,
                idempotency_key: idempotencyKey,
                status: initialStatus,
                retry_count: 0,
                max_retries: maxRetries,
                next_retry_at: now,
                created_at: now,
                updated_at: now
            })
            .select()
            .single();
        if (insErr) {
            if (insErr.code === "23505") {
                const { data: raceExisting } = await this.db
                    .from("recording_upload_jobs")
                    .select("*")
                    .eq("idempotency_key", idempotencyKey)
                    .maybeSingle();
                if (raceExisting) return { ...raceExisting, duplicate: true };
            }
            throw insErr;
        }
        return inserted;
    }

    async listDueUploadJobs(limit = 10) {
        const nowMs = Date.now();
        const now = new Date(nowMs).toISOString();
        const { data, error } = await this.db
            .from("recording_upload_jobs")
            .select("*")
            .in("status", ["PENDING", "STAGED", "RETRY_WAIT"])
            .lte("next_retry_at", now)
            .order("created_at", { ascending: true })
            .limit(limit);
        if (error) throw error;
        return (data || []).filter((j) => !j.locked_until || new Date(j.locked_until).getTime() <= nowMs);
    }

    async tryClaimJob(jobId, workerId, lockTtlMs = 120000) {
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const lockUntil = new Date(nowMs + lockTtlMs).toISOString();
        const { data: current, error: fetchErr } = await this.db
            .from("recording_upload_jobs")
            .select("*")
            .eq("id", jobId)
            .maybeSingle();
        if (fetchErr || !current) return null;
        if (!["PENDING", "STAGED", "RETRY_WAIT"].includes(current.status)) return null;
        if (current.locked_until && new Date(current.locked_until).getTime() > nowMs) return null;

        const { data: claimed, error: updErr } = await this.db
            .from("recording_upload_jobs")
            .update({
                status: "UPLOADING",
                locked_by_worker: workerId,
                locked_until: lockUntil,
                updated_at: nowIso
            })
            .eq("id", jobId)
            .in("status", ["PENDING", "STAGED", "RETRY_WAIT"])
            .select()
            .maybeSingle();
        if (updErr || !claimed) return null;

        await this.db
            .from("exam_recording_segments")
            .update({ upload_status: "UPLOADING", updated_at: nowIso })
            .eq("id", claimed.segment_id);

        return claimed;
    }

    async recoverStaleJobs() {
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const { data: inFlight, error } = await this.db
            .from("recording_upload_jobs")
            .select("*")
            .in("status", ["UPLOADING", "VERIFYING"]);
        if (error) throw error;
        let recovered = 0;
        for (const job of inFlight || []) {
            if (!job.locked_until || new Date(job.locked_until).getTime() <= nowMs || !job.locked_by_worker) {
                const { error: segErr } = await this.db
                    .from("exam_recording_segments")
                    .update({ upload_status: "RETRY_WAIT", updated_at: nowIso })
                    .eq("id", job.segment_id);
                if (segErr) throw segErr;
                const { error: jobErr } = await this.db
                    .from("recording_upload_jobs")
                    .update({
                        status: "RETRY_WAIT",
                        locked_by_worker: null,
                        locked_until: null,
                        next_retry_at: nowIso,
                        last_error: job.last_error || "Recovered stale worker lock after restart",
                        updated_at: nowIso
                    })
                    .eq("id", job.id);
                if (jobErr) throw jobErr;
                recovered += 1;
            }
        }
        return recovered;
    }

    async updateJobAndSegmentState(jobId, segmentId, jobPatch, segmentPatch, recordingId = null) {
        const now = new Date().toISOString();
        const { error: segErr } = await this.db
            .from("exam_recording_segments")
            .update({ ...segmentPatch, updated_at: now })
            .eq("id", segmentId);
        if (segErr) throw segErr;
        if (recordingId) {
            await this.refreshSessionCounters(recordingId).catch(() => {});
        }
        const { error: jobErr } = await this.db
            .from("recording_upload_jobs")
            .update({ ...jobPatch, updated_at: now })
            .eq("id", jobId);
        if (jobErr) throw jobErr;
    }

    async getSegmentById(segmentId) {
        const { data, error } = await this.db
            .from("exam_recording_segments")
            .select("*")
            .eq("id", segmentId)
            .maybeSingle();
        if (error) throw error;
        return data;
    }

    async getRecordingById(recordingId) {
        const { data, error } = await this.db
            .from("exam_recording_sessions")
            .select("*")
            .eq("id", recordingId)
            .maybeSingle();
        if (error) throw error;
        return data;
    }

    async getRecordingDetail(recordingId) {
        const recording = await this.getRecordingById(recordingId);
        if (!recording) return null;
        const [tracksRes, segsRes, jobsRes, examRes, candRes] = await Promise.all([
            this.db.from("exam_recording_tracks").select("*").eq("recording_id", recordingId).order("started_at", { ascending: true }),
            this.db.from("exam_recording_segments").select("*").eq("recording_id", recordingId).order("segment_sequence", { ascending: true }),
            this.db.from("recording_upload_jobs").select("*").eq("recording_id", recordingId).order("created_at", { ascending: true }),
            this.db.from("exams").select("id, exam_name, exam_code").eq("id", recording.exam_id).maybeSingle(),
            this.db.from("exam_candidates").select("id, full_name, registration_id, student_class, hall_ticket_number").eq("id", recording.candidate_id).maybeSingle()
        ]);
        return {
            recording,
            exam: examRes.data || null,
            candidate: candRes.data || null,
            tracks: tracksRes.data || [],
            segments: segsRes.data || [],
            jobs: jobsRes.data || []
        };
    }

    async listRecordings({ examId = null, search = "", status = "", page = 1, pageSize = 25 } = {}) {
        let q = this.db
            .from("exam_recording_sessions")
            .select("*")
            .order("updated_at", { ascending: false });
        if (examId) q = q.eq("exam_id", examId);
        if (status) q = q.eq("status", status);
        const { data: sessions, error } = await q;
        if (error) throw error;
        const rows = sessions || [];

        const examIds = Array.from(new Set(rows.map((r) => r.exam_id).filter(Boolean)));
        const candIds = Array.from(new Set(rows.map((r) => r.candidate_id).filter(Boolean)));
        const [examsRes, candsRes, segsRes] = await Promise.all([
            examIds.length ? this.db.from("exams").select("id, exam_name, exam_code").in("id", examIds) : { data: [] },
            candIds.length ? this.db.from("exam_candidates").select("id, full_name, registration_id, student_class, hall_ticket_number").in("id", candIds) : { data: [] },
            rows.length ? this.db.from("exam_recording_segments").select("recording_id, pikpak_verified_at, upload_status, last_error").in("recording_id", rows.map((r) => r.id)) : { data: [] }
        ]);
        const examMap = new Map((examsRes.data || []).map((e) => [e.id, e]));
        const candMap = new Map((candsRes.data || []).map((c) => [c.id, c]));
        const segByRec = new Map();
        for (const s of segsRes.data || []) {
            const arr = segByRec.get(s.recording_id) || [];
            arr.push(s);
            segByRec.set(s.recording_id, arr);
        }

        const needle = String(search || "").trim().toLowerCase();
        const enriched = rows
            .map((r) => {
                const exam = examMap.get(r.exam_id);
                const cand = candMap.get(r.candidate_id);
                const segs = segByRec.get(r.id) || [];
                const lastVerified = segs
                    .map((s) => s.pikpak_verified_at)
                    .filter(Boolean)
                    .sort()
                    .pop() || null;
                const storageErrors = segs
                    .map((s) => s.last_error)
                    .filter(Boolean)
                    .slice(-3);
                return {
                    ...r,
                    examName: exam?.exam_name || "Unknown Exam",
                    examCode: exam?.exam_code || "",
                    studentName: cand?.full_name || "Unknown Student",
                    registrationId: r.student_registration_id || cand?.registration_id || "",
                    hallTicketNumber: cand?.hall_ticket_number || "",
                    studentClass: cand?.student_class || "",
                    lastSuccessfulUploadAt: lastVerified,
                    storageErrors
                };
            })
            .filter((item) => {
                if (!needle) return true;
                return (
                    item.registrationId.toLowerCase().includes(needle) ||
                    item.studentName.toLowerCase().includes(needle) ||
                    item.hallTicketNumber.toLowerCase().includes(needle) ||
                    item.examName.toLowerCase().includes(needle)
                );
            });

        const cleanPage = Math.max(1, Number(page) || 1);
        const cleanLimit = Math.min(100, Math.max(1, Number(pageSize) || 25));
        const offset = (cleanPage - 1) * cleanLimit;
        return {
            items: enriched.slice(offset, offset + cleanLimit),
            total: enriched.length,
            page: cleanPage,
            pageSize: cleanLimit
        };
    }

    async writeAuditLog({ recordingId = null, segmentId = null, examId = null, candidateId = null, actorRole = "SYSTEM", actorId = null, actionType, details = null }) {
        try {
            await this.db.from("recording_audit_logs").insert({
                id: crypto.randomUUID(),
                recording_id: recordingId,
                segment_id: segmentId,
                exam_id: examId,
                candidate_id: candidateId,
                actor_role: actorRole,
                actor_id: actorId ? String(actorId) : null,
                action_type: actionType,
                details,
                created_at: new Date().toISOString()
            });
        } catch (err) {
            console.warn("[recording.audit] Non-fatal audit insert error:", err.message || err);
        }
    }

    async getQueueDepthSummary() {
        const { data: jobs, error } = await this.db
            .from("recording_upload_jobs")
            .select("status");
        if (error) throw error;
        const counts = {
            PENDING: 0,
            STAGED: 0,
            UPLOADING: 0,
            VERIFYING: 0,
            ARCHIVED: 0,
            RETRY_WAIT: 0,
            FAILED: 0,
            REQUIRES_REVIEW: 0
        };
        for (const j of jobs || []) {
            if (j.status in counts) counts[j.status] += 1;
        }
        return counts;
    }

    async getStudentOwnRecordingSummary(candidateId, studentPoolDb = null) {
        const reader = studentPoolDb || this.db;
        return runWithDbActor({ role: "STUDENT", actorId: candidateId, candidateId }, async () => {
            const { data: sessions, error } = await reader
                .from("exam_recording_sessions")
                .select("id, exam_id, candidate_id, status, camera_status, screen_status, started_at, ended_at")
                .eq("candidate_id", candidateId);
            if (error) throw error;
            return sessions || [];
        });
    }
}

module.exports = { RecordingRepository };
