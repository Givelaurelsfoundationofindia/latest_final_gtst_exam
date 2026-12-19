const { getExamSupabaseServiceClient } = require("../config/supabase");

const ALLOWED_BASE_MIME_TYPES = new Set([
    "video/webm",
    "video/mp4",
    "video/x-matroska"
]);

const MIME_TO_EXTENSION = {
    "video/webm": "webm",
    "video/mp4": "mp4",
    "video/x-matroska": "mkv"
};

const VALID_RECORDING_STATUSES = new Set([
    "initializing",
    "recording",
    "uploading",
    "interrupted",
    "recovery_pending",
    "completed",
    "incomplete",
    "failed"
]);

const ACTIVE_RECORDING_STATUSES = [
    "initializing",
    "recording",
    "uploading",
    "interrupted",
    "recovery_pending"
];

const CLIENT_HEARTBEAT_ALLOWED_STATUSES = new Set([
    "initializing",
    "recording",
    "uploading",
    "interrupted",
    "recovery_pending",
    "failed"
]);

const ALLOWED_RECORDING_EVENTS = new Set([
    "SESSION_STARTED",
    "SESSION_RESUMED",
    "SESSION_FINALIZED",
    "CAMERA_PERMISSION_GRANTED",
    "CAMERA_PERMISSION_REVOKED",
    "CAMERA_DISCONNECTED",
    "CAMERA_RECONNECTED",
    "RECORDING_STARTED",
    "RECORDING_INTERRUPTED",
    "RECORDING_RESUMED",
    "RECORDING_ERROR",
    "SEGMENT_FINALIZATION_FAILED",
    "UPLOAD_FAILED",
    "UPLOAD_RETRY_SUCCEEDED",
    "NETWORK_OFFLINE",
    "NETWORK_ONLINE",
    "TAB_HIDDEN",
    "TAB_VISIBLE",
    "STORAGE_QUOTA_WARNING",
    "RECOVERY_STARTED",
    "RECOVERY_COMPLETED",
    "UNAUTHORIZED_ACCESS_ATTEMPT"
]);

function getRecordingConfig(env = process.env) {
    const parsePositiveInt = (raw, fallback) => {
        const n = Number(raw);
        return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
    };

    const quotaBytes = parsePositiveInt(env.CAMERA_RECORDING_STORAGE_QUOTA_BYTES, 100 * 1024 * 1024 * 1024);
    const hardLimitBytes = parsePositiveInt(env.CAMERA_RECORDING_STORAGE_HARD_LIMIT_BYTES, Math.floor(quotaBytes * 0.95));

    return {
        bucket: (env.CAMERA_RECORDING_BUCKET || "gtst-exam-recordings").trim(),
        maxConcurrentSessions: parsePositiveInt(env.CAMERA_RECORDING_MAX_CONCURRENT, 150),
        maxSegmentBytes: parsePositiveInt(env.CAMERA_RECORDING_MAX_SEGMENT_BYTES, 15 * 1024 * 1024),
        maxSegmentNumber: parsePositiveInt(env.CAMERA_RECORDING_MAX_SEGMENTS, 180),
        defaultSegmentDurationSeconds: parsePositiveInt(env.CAMERA_RECORDING_SEGMENT_SECONDS, 60),
        signedDownloadTtlSeconds: Math.min(300, Math.max(30, parsePositiveInt(env.CAMERA_RECORDING_SIGNED_URL_TTL, 120))),
        storageQuotaBytes: quotaBytes,
        storageHardLimitBytes: hardLimitBytes,
        storageWarnPercent: Math.min(99, Math.max(10, parsePositiveInt(env.CAMERA_RECORDING_STORAGE_WARN_PERCENT, 80))),
        retentionDays: parsePositiveInt(env.CAMERA_RECORDING_RETENTION_DAYS, 30),
        activeHeartbeatWindowMs: parsePositiveInt(env.CAMERA_RECORDING_HEARTBEAT_WINDOW_MS, 5 * 60 * 1000),
        storageUploadNoticeVersion: "camera-only-v1"
    };
}

function normalizeVideoMimeType(rawMimeType) {
    if (typeof rawMimeType !== "string") return null;
    const trimmed = rawMimeType.trim();
    if (!trimmed || trimmed.length > 120) return null;
    const base = trimmed.split(";")[0].trim().toLowerCase();
    if (!ALLOWED_BASE_MIME_TYPES.has(base)) return null;
    return {
        full: trimmed,
        base,
        extension: MIME_TO_EXTENSION[base]
    };
}

function buildCanonicalSegmentPath({ examId, studentId, attemptId, recordingSessionId, segmentNumber, mimeType }) {
    const parsedMime = normalizeVideoMimeType(mimeType);
    if (!parsedMime) {
        throw new Error("Unsupported video MIME type");
    }
    const seq = String(segmentNumber).padStart(4, "0");
    return `${examId}/${studentId}/${attemptId}/${recordingSessionId}/segment_${seq}.${parsedMime.extension}`;
}

function computeMissingSegments(verifiedSegmentNumbers, expectedSegments) {
    const expected = Math.max(0, Math.floor(Number(expectedSegments) || 0));
    if (expected === 0) return [];
    const verifiedSet = new Set(
        (verifiedSegmentNumbers || [])
            .map((n) => Number(n))
            .filter((n) => Number.isInteger(n) && n >= 1)
    );
    const missing = [];
    for (let i = 1; i <= expected; i += 1) {
        if (!verifiedSet.has(i)) missing.push(i);
    }
    return missing;
}

function computeExpectedSegments({ startedAt, endedAt, segmentDurationSeconds = 60, maxSegmentNumber = 0, clientTotalSegments = 0 }) {
    const startMs = startedAt ? Date.parse(startedAt) : NaN;
    const endMs = endedAt ? Date.parse(endedAt) : Date.now();
    const segDur = Math.max(10, Number(segmentDurationSeconds) || 60);
    let elapsedEstimate = 0;
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
        const elapsedSec = Math.max(1, Math.floor((endMs - startMs) / 1000));
        // Only require a segment once at least 15 seconds of that segment elapsed (or 1 segment minimum if session ran).
        elapsedEstimate = Math.max(1, Math.floor((elapsedSec + segDur - 15) / segDur));
    }
    const maxUploaded = Math.max(0, Math.floor(Number(maxSegmentNumber) || 0));
    const clientExpected = Math.max(0, Math.floor(Number(clientTotalSegments) || 0));
    return Math.max(maxUploaded, clientExpected, elapsedEstimate);
}

function evaluateFinalRecordingStatus({ expectedSegments, uploadedSegments, missingSegments }) {
    const expected = Math.max(0, Number(expectedSegments) || 0);
    const uploaded = Math.max(0, Number(uploadedSegments) || 0);
    const missingCount = Array.isArray(missingSegments) ? missingSegments.length : 0;

    if (expected > 0 && uploaded >= expected && missingCount === 0) {
        return "completed";
    }
    if (uploaded > 0) {
        return "incomplete";
    }
    return "failed";
}

function getDefaultStorageClient() {
    return getExamSupabaseServiceClient().storage;
}

async function createSignedSegmentUploadUrl({ storage = getDefaultStorageClient(), bucket, storagePath }) {
    const bucketApi = storage.from(bucket);
    if (typeof bucketApi.createSignedUploadUrl !== "function") {
        throw new Error("Supabase Storage client does not support createSignedUploadUrl");
    }
    const { data, error } = await bucketApi.createSignedUploadUrl(storagePath, { upsert: true });
    if (error || !data?.signedUrl) {
        const err = new Error(error?.message || "Unable to create signed upload URL");
        err.cause = error;
        throw err;
    }
    return {
        signedUrl: data.signedUrl,
        token: data.token || null,
        path: data.path || storagePath
    };
}

async function verifySegmentExistsInStorage({ storage = getDefaultStorageClient(), bucket, storagePath }) {
    const lastSlash = storagePath.lastIndexOf("/");
    const folder = lastSlash >= 0 ? storagePath.slice(0, lastSlash) : "";
    const filename = lastSlash >= 0 ? storagePath.slice(lastSlash + 1) : storagePath;

    const bucketApi = storage.from(bucket);
    const { data, error } = await bucketApi.list(folder, {
        limit: 20,
        search: filename
    });
    if (error) {
        return { verified: false, error: error.message || "Storage verification query failed" };
    }
    const match = (data || []).find((obj) => obj && obj.name === filename);
    if (!match) {
        return { verified: false, error: "Uploaded segment file was not found in private storage" };
    }
    const storedSize = Number(match.metadata?.size ?? match.metadata?.contentLength ?? 0);
    if (Number.isFinite(storedSize) && storedSize === 0 && match.metadata && Object.prototype.hasOwnProperty.call(match.metadata, "size")) {
        return { verified: false, error: "Uploaded segment file is empty (0 bytes)" };
    }
    return {
        verified: true,
        storedSizeBytes: Number.isFinite(storedSize) && storedSize > 0 ? storedSize : null,
        storedMimeType: match.metadata?.mimetype || null
    };
}

async function createSignedSegmentDownloadUrl({
    storage = getDefaultStorageClient(),
    bucket,
    storagePath,
    expiresInSeconds = 120,
    downloadFilename = null
}) {
    const bucketApi = storage.from(bucket);
    const options = downloadFilename ? { download: downloadFilename } : undefined;
    const { data, error } = await bucketApi.createSignedUrl(storagePath, expiresInSeconds, options);
    if (error || !data?.signedUrl) {
        const err = new Error(error?.message || "Unable to create signed playback/download URL");
        err.cause = error;
        throw err;
    }
    return {
        signedUrl: data.signedUrl,
        expiresInSeconds
    };
}

function sanitizeEventMetadata(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const out = {};
    const keys = Object.keys(raw).slice(0, 20);
    for (const k of keys) {
        const v = raw[k];
        if (typeof v === "string") out[k] = v.slice(0, 300);
        else if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
        else if (typeof v === "boolean" || v === null) out[k] = v;
    }
    return Object.keys(out).length ? out : null;
}

module.exports = {
    ALLOWED_BASE_MIME_TYPES,
    VALID_RECORDING_STATUSES,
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
};
