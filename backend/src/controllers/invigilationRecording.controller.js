const crypto = require("node:crypto");
const defaultSupabase = require("../config/examSupabase");
const { getExamSupabaseServiceClient } = require("../config/supabase");
const { logAdminAction } = require("../utils/auditLog");
const { isUuid } = require("../utils/validation");
const {
    ACTIVE_RECORDING_STATUSES,
    CLIENT_HEARTBEAT_ALLOWED_STATUSES,
    ALLOWED_RECORDING_EVENTS,
    getRecordingConfig,
    normalizeVideoMimeType,
    buildCanonicalSegmentPath,
    computeMissingSegments,
    computeExpectedSegments,
    evaluateFinalRecordingStatus,
    createSignedSegmentUploadUrl,
    verifySegmentExistsInStorage,
    createSignedSegmentDownloadUrl,
    sanitizeEventMetadata
} = require("../services/invigilationRecording.service");

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

function createInvigilationRecordingController(deps = {}) {
    const db = deps.db || defaultSupabase;
    const getStorage = deps.getStorage || (() => getExamSupabaseServiceClient().storage);
    const getConfig = deps.getConfig || (() => getRecordingConfig(process.env));
    const auditLog = deps.logAdminAction || logAdminAction;

    async function insertRecordingEvent(recordingSessionId, studentId, eventType, metadata = null) {
        try {
            if (!ALLOWED_RECORDING_EVENTS.has(eventType)) return;
            await db.from("recording_events").insert({
                recording_session_id: recordingSessionId,
                student_id: studentId,
                event_type: eventType,
                event_timestamp: new Date().toISOString(),
                event_metadata: sanitizeEventMetadata(metadata)
            });
        } catch (err) {
            console.warn("[invigilationRecording] non-blocking event log error:", err?.message || err);
        }
    }

    async function loadOwnedSession(recordingSessionId, candidateId) {
        if (!isUuid(recordingSessionId)) {
            return { errorStatus: 400, message: "Valid recording session ID is required" };
        }
        const { data: session, error } = await db
            .from("exam_recordings")
            .select("*")
            .eq("recording_session_id", recordingSessionId)
            .maybeSingle();
        if (error) throw error;
        if (!session) {
            return { errorStatus: 404, message: "Recording session not found" };
        }
        if (session.student_id !== candidateId) {
            await insertRecordingEvent(session.recording_session_id, session.student_id, "UNAUTHORIZED_ACCESS_ATTEMPT", {
                attemptedByCandidateId: candidateId
            });
            return { errorStatus: 403, message: "Forbidden: recording session does not belong to you" };
        }
        return { session };
    }

    async function getVerifiedSegments(recordingSessionId) {
        const { data, error } = await db
            .from("recording_segments")
            .select("id, segment_number, storage_path, file_size_bytes, duration_seconds, mime_type, checksum, upload_status, verified_at, created_at")
            .eq("recording_session_id", recordingSessionId)
            .order("segment_number", { ascending: true });
        if (error) throw error;
        const all = data || [];
        const verified = all.filter((s) => s.upload_status === "verified");
        return { all, verified };
    }

    async function getTotalRecordedBytes() {
        const { data, error } = await db
            .from("exam_recordings")
            .select("total_bytes");
        if (error) throw error;
        return (data || []).reduce((sum, r) => sum + (Number(r.total_bytes) || 0), 0);
    }

    async function countActiveConcurrentSessions(activeHeartbeatWindowMs) {
        const cutoffIso = new Date(Date.now() - activeHeartbeatWindowMs).toISOString();
        const { data, error } = await db
            .from("exam_recordings")
            .select("recording_session_id, status, last_heartbeat_at, updated_at")
            .in("status", ACTIVE_RECORDING_STATUSES);
        if (error) throw error;
        return (data || []).filter((r) => {
            const stamp = r.last_heartbeat_at || r.updated_at;
            return stamp && stamp >= cutoffIso;
        }).length;
    }

    // =========================================================================
    // STUDENT API: POST /api/invigilation/sessions/start
    // =========================================================================
    const startRecordingSession = async (req, res) => {
        try {
            const cfg = getConfig();
            const { candidateId } = req.student;
            const {
                attemptId,
                mimeType = "video/webm",
                segmentDurationSeconds = cfg.defaultSegmentDurationSeconds,
                consentAcknowledged = false
            } = req.body || {};

            if (!isUuid(attemptId)) {
                return res.status(400).json({ success: false, message: "Valid exam attempt ID is required" });
            }

            const parsedMime = normalizeVideoMimeType(mimeType);
            if (!parsedMime) {
                return res.status(400).json({
                    success: false,
                    message: "Unsupported video MIME type. Allowed: video/webm, video/mp4, video/x-matroska"
                });
            }

            const segDuration = Math.min(300, Math.max(10, Math.floor(Number(segmentDurationSeconds) || cfg.defaultSegmentDurationSeconds)));

            // Verify attempt ownership and status
            const { data: attempt, error: attemptErr } = await db
                .from("exam_sessions")
                .select("id, candidate_id, exam_id, status, started_at, deadline_at")
                .eq("id", attemptId)
                .maybeSingle();
            if (attemptErr) throw attemptErr;
            if (!attempt) {
                return res.status(404).json({ success: false, message: "Exam attempt not found" });
            }
            if (attempt.candidate_id !== candidateId) {
                return res.status(403).json({ success: false, message: "Forbidden: exam attempt does not belong to you" });
            }

            // Verify exam exists & is ACTIVE (or attempt is actively IN_PROGRESS / PAUSED)
            const { data: exam, error: examErr } = await db
                .from("exams")
                .select("id, status, exam_name")
                .eq("id", attempt.exam_id)
                .maybeSingle();
            if (examErr) throw examErr;
            if (!exam || (exam.status !== "ACTIVE" && attempt.status !== "IN_PROGRESS")) {
                return res.status(403).json({ success: false, message: "Exam is not active for camera recording" });
            }

            // Idempotent resume if recording session already exists for (exam_id, student_id, attempt_id)
            const { data: existing, error: existErr } = await db
                .from("exam_recordings")
                .select("*")
                .eq("exam_id", attempt.exam_id)
                .eq("student_id", candidateId)
                .eq("attempt_id", attempt.id)
                .maybeSingle();
            if (existErr) throw existErr;

            const nowIso = new Date().toISOString();

            if (existing) {
                const { verified } = await getVerifiedSegments(existing.recording_session_id);
                const uploadedSegmentNumbers = verified.map((s) => s.segment_number);
                const nextStatus = existing.status === "completed" ? "completed" : "recording";

                const updatePatch = {
                    status: nextStatus,
                    last_heartbeat_at: nowIso,
                    updated_at: nowIso
                };
                if (consentAcknowledged && !existing.consent_acknowledged) {
                    updatePatch.consent_acknowledged = true;
                    updatePatch.consent_acknowledged_at = nowIso;
                }
                const { data: resumed, error: resumeErr } = await db
                    .from("exam_recordings")
                    .update(updatePatch)
                    .eq("recording_session_id", existing.recording_session_id)
                    .select("*")
                    .single();
                if (resumeErr) throw resumeErr;

                await insertRecordingEvent(existing.recording_session_id, candidateId, "SESSION_RESUMED", {
                    mimeType: parsedMime.full,
                    uploadedSegments: uploadedSegmentNumbers.length
                });

                return res.json({
                    success: true,
                    resumed: true,
                    session: resumed,
                    recordingSessionId: resumed.recording_session_id,
                    uploadedSegmentNumbers,
                    config: {
                        segmentDurationSeconds: resumed.segment_duration_seconds || segDuration,
                        maxSegmentBytes: cfg.maxSegmentBytes,
                        audioEnabled: false
                    }
                });
            }

            if (attempt.status !== "IN_PROGRESS" && attempt.status !== "PAUSED") {
                return res.status(409).json({
                    success: false,
                    message: "Cannot start a new recording session for a finalized exam attempt"
                });
            }

            // Enforce maximum simultaneous active recording sessions (default 150)
            const activeCount = await countActiveConcurrentSessions(cfg.activeHeartbeatWindowMs);
            if (activeCount >= cfg.maxConcurrentSessions) {
                return res.status(429).json({
                    success: false,
                    code: "MAX_CONCURRENT_RECORDINGS_REACHED",
                    message: `Maximum concurrent recording capacity (${cfg.maxConcurrentSessions}) reached. Please retry shortly.`,
                    activeSessions: activeCount,
                    maxConcurrentSessions: cfg.maxConcurrentSessions
                });
            }

            const retentionDate = new Date(Date.now() + cfg.retentionDays * 24 * 60 * 60 * 1000).toISOString();
            const newRecordingSessionId = crypto.randomUUID();
            const { data: created, error: createErr } = await db
                .from("exam_recordings")
                .insert({
                    exam_id: attempt.exam_id,
                    student_id: candidateId,
                    attempt_id: attempt.id,
                    recording_session_id: newRecordingSessionId,
                    status: "recording",
                    consent_acknowledged: Boolean(consentAcknowledged),
                    consent_acknowledged_at: consentAcknowledged ? nowIso : null,
                    mime_type: parsedMime.full,
                    segment_duration_seconds: segDuration,
                    recording_started_at: nowIso,
                    expected_segments: 0,
                    uploaded_segments: 0,
                    missing_segments: [],
                    total_bytes: 0,
                    last_heartbeat_at: nowIso,
                    retention_expires_at: retentionDate,
                    created_at: nowIso,
                    updated_at: nowIso
                })
                .select("*")
                .single();
            if (createErr) throw createErr;

            await insertRecordingEvent(created.recording_session_id, candidateId, "SESSION_STARTED", {
                mimeType: parsedMime.full,
                segmentDurationSeconds: segDuration,
                audioEnabled: false
            });

            return res.status(201).json({
                success: true,
                resumed: false,
                session: created,
                recordingSessionId: created.recording_session_id,
                uploadedSegmentNumbers: [],
                config: {
                    segmentDurationSeconds: segDuration,
                    maxSegmentBytes: cfg.maxSegmentBytes,
                    audioEnabled: false
                }
            });
        } catch (error) {
            console.error("[invigilationRecording.startRecordingSession] error:", error);
            return res.status(500).json({ success: false, message: "Unable to start camera recording session" });
        }
    };

    // =========================================================================
    // STUDENT API: POST /api/invigilation/sessions/:id/upload-url
    // =========================================================================
    const createSegmentUploadUrl = async (req, res) => {
        try {
            const cfg = getConfig();
            const { candidateId } = req.student;
            const recordingSessionId = req.params.id;
            const { segmentNumber, fileSizeBytes, mimeType, storagePath: clientSuppliedPath } = req.body || {};

            // Explicitly reject any attempt by a client to dictate a storage path
            if (clientSuppliedPath !== undefined) {
                return res.status(400).json({
                    success: false,
                    code: "CLIENT_STORAGE_PATH_FORBIDDEN",
                    message: "Client-supplied storage paths are not allowed"
                });
            }

            const owned = await loadOwnedSession(recordingSessionId, candidateId);
            if (owned.errorStatus) {
                return res.status(owned.errorStatus).json({ success: false, message: owned.message });
            }
            const session = owned.session;

            if (session.status === "completed") {
                return res.status(409).json({
                    success: false,
                    code: "RECORDING_ALREADY_COMPLETED",
                    message: "Recording session is already completed"
                });
            }

            const segNum = Number(segmentNumber);
            if (!Number.isInteger(segNum) || segNum < 1 || segNum > cfg.maxSegmentNumber) {
                return res.status(400).json({
                    success: false,
                    message: `segmentNumber must be an integer between 1 and ${cfg.maxSegmentNumber}`
                });
            }

            const sizeBytes = Number(fileSizeBytes);
            if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > cfg.maxSegmentBytes) {
                return res.status(400).json({
                    success: false,
                    message: `fileSizeBytes must be between 1 and ${cfg.maxSegmentBytes} bytes`
                });
            }

            const parsedMime = normalizeVideoMimeType(mimeType || session.mime_type || "video/webm");
            if (!parsedMime) {
                return res.status(400).json({
                    success: false,
                    message: "Unsupported video MIME type"
                });
            }

            // Duplicate prevention: if already verified, return idempotent success
            const { data: existingSeg, error: segLookupErr } = await db
                .from("recording_segments")
                .select("*")
                .eq("recording_session_id", recordingSessionId)
                .eq("segment_number", segNum)
                .maybeSingle();
            if (segLookupErr) throw segLookupErr;

            if (existingSeg && existingSeg.upload_status === "verified") {
                return res.json({
                    success: true,
                    alreadyUploaded: true,
                    segmentNumber: segNum,
                    segment: existingSeg
                });
            }

            // Enforce storage hard safety limit (never silently blow past Supabase Pro 100 GB quota)
            const currentTotalBytes = await getTotalRecordedBytes();
            if (currentTotalBytes + sizeBytes > cfg.storageHardLimitBytes) {
                await insertRecordingEvent(recordingSessionId, candidateId, "STORAGE_QUOTA_WARNING", {
                    currentTotalBytes,
                    hardLimitBytes: cfg.storageHardLimitBytes
                });
                return res.status(507).json({
                    success: false,
                    code: "RECORDING_STORAGE_QUOTA_EXCEEDED",
                    message: "Recording storage quota threshold reached. Contact administrator."
                });
            }

            const canonicalPath = existingSeg?.storage_path || buildCanonicalSegmentPath({
                examId: session.exam_id,
                studentId: session.student_id,
                attemptId: session.attempt_id || session.recording_session_id,
                recordingSessionId: session.recording_session_id,
                segmentNumber: segNum,
                mimeType: parsedMime.full
            });

            const signed = await createSignedSegmentUploadUrl({
                storage: getStorage(),
                bucket: cfg.bucket,
                storagePath: canonicalPath
            });

            const nowIso = new Date().toISOString();
            const { error: upsertErr } = await db
                .from("recording_segments")
                .upsert({
                    recording_session_id: recordingSessionId,
                    student_id: candidateId,
                    segment_number: segNum,
                    storage_path: canonicalPath,
                    file_size_bytes: Math.floor(sizeBytes),
                    mime_type: parsedMime.full,
                    upload_status: "url_issued",
                    updated_at: nowIso
                }, { onConflict: "recording_session_id,segment_number" });
            if (upsertErr) throw upsertErr;

            await db
                .from("exam_recordings")
                .update({
                    status: session.status === "initializing" ? "recording" : session.status,
                    last_heartbeat_at: nowIso,
                    updated_at: nowIso
                })
                .eq("recording_session_id", recordingSessionId);

            return res.json({
                success: true,
                alreadyUploaded: false,
                recordingSessionId,
                segmentNumber: segNum,
                bucket: cfg.bucket,
                uploadUrl: signed.signedUrl,
                token: signed.token,
                contentType: parsedMime.base
            });
        } catch (error) {
            console.error("[invigilationRecording.createSegmentUploadUrl] error:", error);
            return res.status(500).json({ success: false, message: "Unable to issue signed upload URL" });
        }
    };

    // =========================================================================
    // STUDENT API: POST /api/invigilation/sessions/:id/confirm-segment
    // =========================================================================
    const confirmSegmentUpload = async (req, res) => {
        try {
            const cfg = getConfig();
            const { candidateId } = req.student;
            const recordingSessionId = req.params.id;
            const { segmentNumber, fileSizeBytes, mimeType, checksum, durationSeconds } = req.body || {};

            const owned = await loadOwnedSession(recordingSessionId, candidateId);
            if (owned.errorStatus) {
                return res.status(owned.errorStatus).json({ success: false, message: owned.message });
            }
            const session = owned.session;

            const segNum = Number(segmentNumber);
            if (!Number.isInteger(segNum) || segNum < 1 || segNum > cfg.maxSegmentNumber) {
                return res.status(400).json({ success: false, message: "Valid segmentNumber is required" });
            }

            if (checksum != null && (typeof checksum !== "string" || !SHA256_HEX_RE.test(checksum.trim()))) {
                return res.status(400).json({ success: false, message: "checksum must be a valid 64-character SHA-256 hex digest" });
            }

            const { data: segRow, error: segErr } = await db
                .from("recording_segments")
                .select("*")
                .eq("recording_session_id", recordingSessionId)
                .eq("segment_number", segNum)
                .maybeSingle();
            if (segErr) throw segErr;
            if (!segRow) {
                return res.status(404).json({
                    success: false,
                    message: "Segment upload authorization not found. Request an upload URL first."
                });
            }

            if (segRow.upload_status === "verified") {
                const { verified } = await getVerifiedSegments(recordingSessionId);
                return res.json({
                    success: true,
                    alreadyVerified: true,
                    segment: segRow,
                    uploadedSegments: verified.length,
                    totalBytes: Number(session.total_bytes || 0)
                });
            }

            // Independently verify file exists in Supabase Storage (never trust client alone)
            const verification = await verifySegmentExistsInStorage({
                storage: getStorage(),
                bucket: cfg.bucket,
                storagePath: segRow.storage_path
            });

            if (!verification.verified) {
                await db
                    .from("recording_segments")
                    .update({ upload_status: "failed", updated_at: new Date().toISOString() })
                    .eq("id", segRow.id);
                await insertRecordingEvent(recordingSessionId, candidateId, "UPLOAD_FAILED", {
                    segmentNumber: segNum,
                    reason: verification.error
                });
                return res.status(422).json({
                    success: false,
                    code: "STORAGE_VERIFICATION_FAILED",
                    message: verification.error || "Segment file could not be verified in storage"
                });
            }

            const verifiedSize = verification.storedSizeBytes || Math.floor(Number(fileSizeBytes) || Number(segRow.file_size_bytes) || 0);
            if (verifiedSize <= 0 || verifiedSize > cfg.maxSegmentBytes) {
                return res.status(400).json({ success: false, message: "Segment size is out of allowed bounds" });
            }

            const parsedMime = mimeType ? normalizeVideoMimeType(mimeType) : null;
            const nowIso = new Date().toISOString();

            const { data: verifiedSeg, error: updSegErr } = await db
                .from("recording_segments")
                .update({
                    file_size_bytes: verifiedSize,
                    duration_seconds: Number.isFinite(Number(durationSeconds)) ? Math.max(0, Math.round(Number(durationSeconds))) : segRow.duration_seconds,
                    mime_type: parsedMime ? parsedMime.full : segRow.mime_type,
                    checksum: checksum ? checksum.trim().toLowerCase() : segRow.checksum,
                    upload_status: "verified",
                    verified_at: nowIso,
                    updated_at: nowIso
                })
                .eq("id", segRow.id)
                .select("*")
                .single();
            if (updSegErr) throw updSegErr;

            // Recalculate authoritative session totals
            const { verified } = await getVerifiedSegments(recordingSessionId);
            const verifiedNums = verified.map((s) => s.segment_number);
            const maxSegNum = verifiedNums.length ? Math.max(...verifiedNums) : 0;
            const expectedSoFar = Math.max(Number(session.expected_segments || 0), maxSegNum);
            const missingSoFar = computeMissingSegments(verifiedNums, expectedSoFar);
            const totalBytes = verified.reduce((sum, s) => sum + (Number(s.file_size_bytes) || 0), 0);

            const { data: updatedSession, error: updSessErr } = await db
                .from("exam_recordings")
                .update({
                    expected_segments: expectedSoFar,
                    uploaded_segments: verified.length,
                    missing_segments: missingSoFar,
                    total_bytes: totalBytes,
                    last_heartbeat_at: nowIso,
                    updated_at: nowIso
                })
                .eq("recording_session_id", recordingSessionId)
                .select("*")
                .single();
            if (updSessErr) throw updSessErr;

            return res.json({
                success: true,
                alreadyVerified: false,
                segment: verifiedSeg,
                session: updatedSession,
                uploadedSegments: verified.length,
                missingSegments: missingSoFar,
                totalBytes
            });
        } catch (error) {
            console.error("[invigilationRecording.confirmSegmentUpload] error:", error);
            return res.status(500).json({ success: false, message: "Unable to confirm segment upload" });
        }
    };

    // =========================================================================
    // STUDENT API: POST /api/invigilation/sessions/:id/heartbeat
    // =========================================================================
    const recordSessionHeartbeat = async (req, res) => {
        try {
            const { candidateId } = req.student;
            const recordingSessionId = req.params.id;
            const { status, pendingLocalSegments, cameraActive, lastError } = req.body || {};

            const owned = await loadOwnedSession(recordingSessionId, candidateId);
            if (owned.errorStatus) {
                return res.status(owned.errorStatus).json({ success: false, message: owned.message });
            }
            const session = owned.session;

            const nowIso = new Date().toISOString();
            const patch = {
                last_heartbeat_at: nowIso,
                updated_at: nowIso
            };

            // Client heartbeat can update active runtime status (never 'completed')
            if (
                session.status !== "completed" &&
                typeof status === "string" &&
                CLIENT_HEARTBEAT_ALLOWED_STATUSES.has(status)
            ) {
                patch.status = status;
            }
            if (typeof lastError === "string" && lastError.trim()) {
                patch.last_error = lastError.trim().slice(0, 400);
            } else if (cameraActive === true && session.last_error) {
                patch.last_error = null;
            }

            const { data: updated, error: updErr } = await db
                .from("exam_recordings")
                .update(patch)
                .eq("recording_session_id", recordingSessionId)
                .select("*")
                .single();
            if (updErr) throw updErr;

            return res.json({
                success: true,
                serverTime: nowIso,
                status: updated.status,
                uploadedSegments: updated.uploaded_segments,
                missingSegments: updated.missing_segments || [],
                pendingLocalSegments: Number.isFinite(Number(pendingLocalSegments)) ? Number(pendingLocalSegments) : 0
            });
        } catch (error) {
            console.error("[invigilationRecording.recordSessionHeartbeat] error:", error);
            return res.status(500).json({ success: false, message: "Unable to record heartbeat" });
        }
    };

    // =========================================================================
    // STUDENT API: POST /api/invigilation/sessions/:id/finalize
    // =========================================================================
    const finalizeRecordingSession = async (req, res) => {
        try {
            const { candidateId } = req.student;
            const recordingSessionId = req.params.id;
            const { totalSegmentsExpected = 0, reason = "exam_submitted" } = req.body || {};

            const owned = await loadOwnedSession(recordingSessionId, candidateId);
            if (owned.errorStatus) {
                return res.status(owned.errorStatus).json({ success: false, message: owned.message });
            }
            const session = owned.session;
            const nowIso = new Date().toISOString();

            // Idempotent finalize: once already completed, never inflate expected_segments on retry
            if (session.status === "completed") {
                return res.json({
                    success: true,
                    alreadyFinalized: true,
                    session,
                    status: session.status,
                    expectedSegments: Number(session.expected_segments || 0),
                    uploadedSegments: Number(session.uploaded_segments || 0),
                    missingSegments: Array.isArray(session.missing_segments) ? session.missing_segments : [],
                    totalBytes: Number(session.total_bytes || 0)
                });
            }

            const endIso = session.recording_ended_at || nowIso;
            const { verified } = await getVerifiedSegments(recordingSessionId);
            const verifiedNums = verified.map((s) => s.segment_number);
            const maxUploaded = verifiedNums.length ? Math.max(...verifiedNums) : 0;
            const totalBytes = verified.reduce((sum, s) => sum + (Number(s.file_size_bytes) || 0), 0);

            const expectedSegments = computeExpectedSegments({
                startedAt: session.recording_started_at,
                endedAt: endIso,
                segmentDurationSeconds: session.segment_duration_seconds || 60,
                maxSegmentNumber: maxUploaded,
                clientTotalSegments: Number(totalSegmentsExpected) || 0
            });

            const missingSegments = computeMissingSegments(verifiedNums, expectedSegments);
            const finalStatus = evaluateFinalRecordingStatus({
                expectedSegments,
                uploadedSegments: verified.length,
                missingSegments
            });

            const { data: finalized, error: finErr } = await db
                .from("exam_recordings")
                .update({
                    status: finalStatus,
                    recording_ended_at: session.recording_ended_at || nowIso,
                    expected_segments: expectedSegments,
                    uploaded_segments: verified.length,
                    missing_segments: missingSegments,
                    total_bytes: totalBytes,
                    last_heartbeat_at: nowIso,
                    updated_at: nowIso
                })
                .eq("recording_session_id", recordingSessionId)
                .select("*")
                .single();
            if (finErr) throw finErr;

            await insertRecordingEvent(recordingSessionId, candidateId, "SESSION_FINALIZED", {
                reason: String(reason || "exam_submitted").slice(0, 120),
                finalStatus,
                expectedSegments,
                uploadedSegments: verified.length,
                missingCount: missingSegments.length,
                totalBytes
            });

            return res.json({
                success: true,
                session: finalized,
                status: finalized.status,
                expectedSegments,
                uploadedSegments: verified.length,
                missingSegments,
                totalBytes
            });
        } catch (error) {
            console.error("[invigilationRecording.finalizeRecordingSession] error:", error);
            return res.status(500).json({ success: false, message: "Unable to finalize recording session" });
        }
    };

    // =========================================================================
    // STUDENT API: GET /api/invigilation/sessions/:id/status
    // =========================================================================
    const getRecordingSessionStatus = async (req, res) => {
        try {
            const { candidateId } = req.student;
            const recordingSessionId = req.params.id;

            const owned = await loadOwnedSession(recordingSessionId, candidateId);
            if (owned.errorStatus) {
                return res.status(owned.errorStatus).json({ success: false, message: owned.message });
            }
            const session = owned.session;
            const { verified } = await getVerifiedSegments(recordingSessionId);
            const uploadedSegmentNumbers = verified.map((s) => s.segment_number);

            return res.json({
                success: true,
                recordingSessionId: session.recording_session_id,
                status: session.status,
                expectedSegments: session.expected_segments,
                uploadedSegments: verified.length,
                uploadedSegmentNumbers,
                missingSegments: session.missing_segments || [],
                totalBytes: Number(session.total_bytes || 0),
                recordingStartedAt: session.recording_started_at,
                recordingEndedAt: session.recording_ended_at,
                lastHeartbeatAt: session.last_heartbeat_at
            });
        } catch (error) {
            console.error("[invigilationRecording.getRecordingSessionStatus] error:", error);
            return res.status(500).json({ success: false, message: "Unable to fetch recording status" });
        }
    };

    // =========================================================================
    // STUDENT API: POST /api/invigilation/sessions/:id/events
    // =========================================================================
    const recordSessionEvent = async (req, res) => {
        try {
            const { candidateId } = req.student;
            const recordingSessionId = req.params.id;
            const { eventType, eventMetadata } = req.body || {};

            if (typeof eventType !== "string" || !ALLOWED_RECORDING_EVENTS.has(eventType)) {
                return res.status(400).json({
                    success: false,
                    message: "Unsupported recording eventType"
                });
            }

            const owned = await loadOwnedSession(recordingSessionId, candidateId);
            if (owned.errorStatus) {
                return res.status(owned.errorStatus).json({ success: false, message: owned.message });
            }

            const nowIso = new Date().toISOString();
            const { data: created, error } = await db
                .from("recording_events")
                .insert({
                    recording_session_id: recordingSessionId,
                    student_id: candidateId,
                    event_type: eventType,
                    event_timestamp: nowIso,
                    event_metadata: sanitizeEventMetadata(eventMetadata)
                })
                .select("*")
                .single();
            if (error) throw error;

            // Update session status accurately on critical interruption events
            if (
                owned.session.status !== "completed" &&
                ["CAMERA_PERMISSION_REVOKED", "CAMERA_DISCONNECTED", "RECORDING_INTERRUPTED"].includes(eventType)
            ) {
                await db
                    .from("exam_recordings")
                    .update({
                        status: "interrupted",
                        last_error: eventType,
                        updated_at: nowIso
                    })
                    .eq("recording_session_id", recordingSessionId);
            } else if (
                owned.session.status === "interrupted" &&
                ["CAMERA_RECONNECTED", "RECORDING_RESUMED"].includes(eventType)
            ) {
                await db
                    .from("exam_recordings")
                    .update({
                        status: "recording",
                        last_error: null,
                        last_heartbeat_at: nowIso,
                        updated_at: nowIso
                    })
                    .eq("recording_session_id", recordingSessionId);
            }

            return res.status(201).json({
                success: true,
                event: created
            });
        } catch (error) {
            console.error("[invigilationRecording.recordSessionEvent] error:", error);
            return res.status(500).json({ success: false, message: "Unable to record event" });
        }
    };

    // =========================================================================
    // ADMIN API: GET /api/admin/camera-recordings/summary
    // =========================================================================
    const getAdminRecordingSummary = async (req, res) => {
        try {
            const cfg = getConfig();
            const examId = isUuid(req.query?.examId) ? req.query.examId : null;

            const [candCountRes, activeExamRes, recRes] = await Promise.all([
                db.from("exam_candidates").select("id", { count: "exact", head: true }),
                examId
                    ? db.from("exam_sessions").select("id", { count: "exact", head: true }).eq("exam_id", examId).eq("status", "IN_PROGRESS")
                    : db.from("exam_sessions").select("id", { count: "exact", head: true }).eq("status", "IN_PROGRESS"),
                examId
                    ? db.from("exam_recordings").select("status, total_bytes, uploaded_segments, expected_segments, missing_segments, last_heartbeat_at, updated_at").eq("exam_id", examId)
                    : db.from("exam_recordings").select("status, total_bytes, uploaded_segments, expected_segments, missing_segments, last_heartbeat_at, updated_at")
            ]);

            if (recRes.error) throw recRes.error;
            const rows = recRes.data || [];
            const cutoffIso = new Date(Date.now() - cfg.activeHeartbeatWindowMs).toISOString();

            const counts = {
                totalSessions: rows.length,
                activeRecordingSessions: 0,
                completedRecordings: 0,
                incompleteRecordings: 0,
                failedRecordings: 0,
                uploadingRecordings: 0,
                interruptedRecordings: 0,
                recoveryPendingRecordings: 0,
                totalUploadedSegments: 0,
                totalMissingSegments: 0,
                totalStorageBytes: 0
            };

            for (const row of rows) {
                counts.totalStorageBytes += Number(row.total_bytes || 0);
                counts.totalUploadedSegments += Number(row.uploaded_segments || 0);
                counts.totalMissingSegments += Array.isArray(row.missing_segments) ? row.missing_segments.length : 0;

                const st = String(row.status || "");
                const stamp = row.last_heartbeat_at || row.updated_at;
                if (ACTIVE_RECORDING_STATUSES.includes(st) && stamp && stamp >= cutoffIso) {
                    counts.activeRecordingSessions += 1;
                }
                if (st === "completed") counts.completedRecordings += 1;
                else if (st === "incomplete") counts.incompleteRecordings += 1;
                else if (st === "failed") counts.failedRecordings += 1;
                else if (st === "uploading") counts.uploadingRecordings += 1;
                else if (st === "interrupted") counts.interruptedRecordings += 1;
                else if (st === "recovery_pending") counts.recoveryPendingRecordings += 1;
            }

            const storagePercentUsed = cfg.storageQuotaBytes > 0
                ? Number(((counts.totalStorageBytes / cfg.storageQuotaBytes) * 100).toFixed(2))
                : 0;

            const storageAlertLevel =
                counts.totalStorageBytes >= cfg.storageHardLimitBytes
                    ? "critical"
                    : storagePercentUsed >= cfg.storageWarnPercent
                        ? "warning"
                        : "ok";

            return res.json({
                success: true,
                summary: {
                    totalRegisteredStudents: candCountRes.count ?? 0,
                    activeExamStudents: activeExamRes.count ?? 0,
                    ...counts,
                    maxConcurrentLimit: cfg.maxConcurrentSessions,
                    storageQuotaBytes: cfg.storageQuotaBytes,
                    storageHardLimitBytes: cfg.storageHardLimitBytes,
                    storageWarnPercent: cfg.storageWarnPercent,
                    storagePercentUsed,
                    storageAlertLevel,
                    retentionDays: cfg.retentionDays,
                    bucket: cfg.bucket
                }
            });
        } catch (error) {
            console.error("[invigilationRecording.getAdminRecordingSummary] error:", error);
            return res.status(500).json({ success: false, message: "Unable to load recording summary" });
        }
    };

    // =========================================================================
    // ADMIN API: GET /api/admin/camera-recordings
    // =========================================================================
    const listAdminRecordings = async (req, res) => {
        try {
            const examId = isUuid(req.query?.examId) ? req.query.examId : null;
            const status = typeof req.query?.status === "string" && req.query.status.trim() ? req.query.status.trim() : null;
            const search = typeof req.query?.search === "string" ? req.query.search.trim().toLowerCase() : "";
            const page = Math.max(1, Math.floor(Number(req.query?.page) || 1));
            const pageSize = Math.min(200, Math.max(1, Math.floor(Number(req.query?.pageSize) || 50)));

            let query = db
                .from("exam_recordings")
                .select("*")
                .order("updated_at", { ascending: false });

            if (examId) query = query.eq("exam_id", examId);
            if (status) query = query.eq("status", status);

            const { data: rows, error } = await query;
            if (error) throw error;
            const recordings = rows || [];

            const studentIds = [...new Set(recordings.map((r) => r.student_id).filter(Boolean))];
            const examIds = [...new Set(recordings.map((r) => r.exam_id).filter(Boolean))];
            const attemptIds = [...new Set(recordings.map((r) => r.attempt_id).filter(Boolean))];

            const [candRes, examsRes, attemptsRes] = await Promise.all([
                studentIds.length
                    ? db.from("exam_candidates").select("id, registration_id, hall_ticket_number, full_name, student_class").in("id", studentIds)
                    : Promise.resolve({ data: [] }),
                examIds.length
                    ? db.from("exams").select("id, exam_name, exam_code, status").in("id", examIds)
                    : Promise.resolve({ data: [] }),
                attemptIds.length
                    ? db.from("exam_sessions").select("id, status, started_at, submitted_at").in("id", attemptIds)
                    : Promise.resolve({ data: [] })
            ]);

            const candMap = new Map((candRes.data || []).map((c) => [c.id, c]));
            const examMap = new Map((examsRes.data || []).map((e) => [e.id, e]));
            const attemptMap = new Map((attemptsRes.data || []).map((a) => [a.id, a]));

            let enriched = recordings.map((r) => {
                const c = candMap.get(r.student_id);
                const e = examMap.get(r.exam_id);
                const a = attemptMap.get(r.attempt_id);
                const missingArr = Array.isArray(r.missing_segments) ? r.missing_segments : [];
                return {
                    ...r,
                    total_bytes: Number(r.total_bytes || 0),
                    missing_segments: missingArr,
                    missing_segment_count: missingArr.length,
                    studentName: c?.full_name || "Unknown Student",
                    registrationId: c?.registration_id || r.student_id,
                    hallTicketNumber: c?.hall_ticket_number || "",
                    studentClass: c?.student_class || "",
                    examName: e?.exam_name || "Exam",
                    examCode: e?.exam_code || "",
                    attemptStatus: a?.status || null
                };
            });

            if (search) {
                enriched = enriched.filter((item) =>
                    String(item.registrationId || "").toLowerCase().includes(search) ||
                    String(item.studentName || "").toLowerCase().includes(search) ||
                    String(item.hallTicketNumber || "").toLowerCase().includes(search) ||
                    String(item.student_id || "").toLowerCase().includes(search) ||
                    String(item.examName || "").toLowerCase().includes(search)
                );
            }

            const total = enriched.length;
            const start = (page - 1) * pageSize;
            const items = enriched.slice(start, start + pageSize);

            return res.json({
                success: true,
                page,
                pageSize,
                total,
                items
            });
        } catch (error) {
            console.error("[invigilationRecording.listAdminRecordings] error:", error);
            return res.status(500).json({ success: false, message: "Unable to list camera recordings" });
        }
    };

    // =========================================================================
    // ADMIN API: GET /api/admin/camera-recordings/:recordingSessionId
    // =========================================================================
    const getAdminRecordingDetail = async (req, res) => {
        try {
            const { recordingSessionId } = req.params;
            if (!isUuid(recordingSessionId)) {
                return res.status(400).json({ success: false, message: "Valid recordingSessionId is required" });
            }

            const { data: session, error } = await db
                .from("exam_recordings")
                .select("*")
                .eq("recording_session_id", recordingSessionId)
                .maybeSingle();
            if (error) throw error;
            if (!session) {
                return res.status(404).json({ success: false, message: "Recording session not found" });
            }

            const [candRes, examRes, segRes, evtRes] = await Promise.all([
                db.from("exam_candidates").select("id, registration_id, hall_ticket_number, full_name, student_class").eq("id", session.student_id).maybeSingle(),
                db.from("exams").select("id, exam_name, exam_code").eq("id", session.exam_id).maybeSingle(),
                db.from("recording_segments").select("*").eq("recording_session_id", recordingSessionId).order("segment_number", { ascending: true }),
                db.from("recording_events").select("*").eq("recording_session_id", recordingSessionId).order("event_timestamp", { ascending: false }).limit(200)
            ]);

            if (segRes.error) throw segRes.error;
            if (evtRes.error) throw evtRes.error;

            const segments = (segRes.data || []).map((s) => ({
                ...s,
                file_size_bytes: Number(s.file_size_bytes || 0)
            }));
            const verifiedNums = segments.filter((s) => s.upload_status === "verified").map((s) => s.segment_number);
            const expected = Math.max(Number(session.expected_segments || 0), verifiedNums.length ? Math.max(...verifiedNums) : 0);
            const missingSegments = computeMissingSegments(verifiedNums, expected);

            await auditLog(req.admin.id, "CAMERA_RECORDING_VIEWED", "exam_recordings", recordingSessionId, {
                studentId: session.student_id,
                examId: session.exam_id,
                segmentCount: segments.length
            });

            return res.json({
                success: true,
                recording: {
                    ...session,
                    total_bytes: Number(session.total_bytes || 0),
                    missing_segments: missingSegments,
                    studentName: candRes.data?.full_name || "Unknown Student",
                    registrationId: candRes.data?.registration_id || session.student_id,
                    hallTicketNumber: candRes.data?.hall_ticket_number || "",
                    studentClass: candRes.data?.student_class || "",
                    examName: examRes.data?.exam_name || "Exam",
                    examCode: examRes.data?.exam_code || ""
                },
                segments,
                missingSegments,
                events: evtRes.data || []
            });
        } catch (error) {
            console.error("[invigilationRecording.getAdminRecordingDetail] error:", error);
            return res.status(500).json({ success: false, message: "Unable to load recording detail" });
        }
    };

    // =========================================================================
    // ADMIN API: GET /api/admin/camera-recordings/:recordingSessionId/segments/:segmentId/signed-url
    // =========================================================================
    const getAdminSegmentSignedUrl = async (req, res) => {
        try {
            const cfg = getConfig();
            const { recordingSessionId, segmentId } = req.params;
            const download = req.query?.download === "1" || req.query?.download === "true";

            if (!isUuid(recordingSessionId) || !isUuid(segmentId)) {
                return res.status(400).json({ success: false, message: "Valid recordingSessionId and segmentId are required" });
            }

            const { data: segment, error } = await db
                .from("recording_segments")
                .select("*")
                .eq("id", segmentId)
                .eq("recording_session_id", recordingSessionId)
                .maybeSingle();
            if (error) throw error;
            if (!segment) {
                return res.status(404).json({ success: false, message: "Recording segment not found" });
            }
            if (segment.upload_status !== "verified") {
                return res.status(409).json({
                    success: false,
                    message: "Segment is not verified in private storage yet"
                });
            }

            const ext = (normalizeVideoMimeType(segment.mime_type)?.extension) || "webm";
            const downloadFilename = download
                ? `recording_${recordingSessionId.slice(0, 8)}_seg_${String(segment.segment_number).padStart(4, "0")}.${ext}`
                : null;

            const signed = await createSignedSegmentDownloadUrl({
                storage: getStorage(),
                bucket: cfg.bucket,
                storagePath: segment.storage_path,
                expiresInSeconds: cfg.signedDownloadTtlSeconds,
                downloadFilename
            });

            await auditLog(
                req.admin.id,
                download ? "CAMERA_RECORDING_SEGMENT_DOWNLOADED" : "CAMERA_RECORDING_SEGMENT_PLAYED",
                "recording_segments",
                segment.id,
                {
                    recordingSessionId,
                    studentId: segment.student_id,
                    segmentNumber: segment.segment_number,
                    expiresInSeconds: signed.expiresInSeconds
                }
            );

            return res.json({
                success: true,
                segmentId: segment.id,
                segmentNumber: segment.segment_number,
                mimeType: segment.mime_type,
                fileSizeBytes: Number(segment.file_size_bytes || 0),
                signedUrl: signed.signedUrl,
                expiresInSeconds: signed.expiresInSeconds
            });
        } catch (error) {
            console.error("[invigilationRecording.getAdminSegmentSignedUrl] error:", error);
            return res.status(500).json({ success: false, message: "Unable to generate signed segment URL" });
        }
    };

    return {
        startRecordingSession,
        createSegmentUploadUrl,
        confirmSegmentUpload,
        recordSessionHeartbeat,
        finalizeRecordingSession,
        getRecordingSessionStatus,
        recordSessionEvent,
        getAdminRecordingSummary,
        listAdminRecordings,
        getAdminRecordingDetail,
        getAdminSegmentSignedUrl
    };
}

module.exports = {
    createInvigilationRecordingController
};
