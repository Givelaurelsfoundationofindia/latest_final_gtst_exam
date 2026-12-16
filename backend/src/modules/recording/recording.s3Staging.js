/**
 * Encrypted EC2 Ephemeral Temporary Staging Store for GTST+ Exam Recordings.
 *
 * Architecture policy (PikPak-Only Permanent Video Storage):
 * - PikPak is the ONLY permanent video archive for GTST recordings.
 * - AWS S3 MUST NOT store recording videos or act as a recording fallback.
 * - Any attempt to enable S3 mode or configure S3_RECORDING_STAGING_BUCKET
 *   fails closed with error code `RECORDING_S3_DISABLED`.
 * - Temporary processing uses encrypted EC2 ephemeral storage only, with
 *   real free-disk monitoring (`fs.promises.statfs`), disk-pressure protection,
 *   and strict verified-only cleanup (`verifiedArchived && pikpakVerifiedAt`).
 * - Unarchived segments are NEVER deleted to reclaim disk space.
 */
const path = require("node:path");
const { mkdir, writeFile, readFile, stat, statfs, unlink, readdir } = require("node:fs/promises");

const AWS_REGION_RE = /^[a-z]{2}(-[a-z0-9]+)+-\d+$/;
const EPHEMERAL_BUCKET_MARKER = "ec2-ephemeral";

function getNodeEnv() {
    return String(process.env.NODE_ENV || "").trim().toLowerCase();
}

function isProductionEnv() {
    return getNodeEnv() === "production";
}

function isValidAwsRegion(region) {
    return AWS_REGION_RE.test(String(region || "").trim());
}

function createConfigError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
}

function getStagingConfig() {
    const s3BucketConfigured = String(process.env.S3_RECORDING_STAGING_BUCKET || "").trim();
    const region = String(process.env.AWS_REGION || "ap-south-1").trim();
    const kmsKeyId = String(process.env.RECORDING_KMS_KEY_ID || process.env.AWS_KMS_KEY_ID || "").trim();
    const configuredDir = String(
        process.env.RECORDING_EPHEMERAL_DIR ||
            process.env.RECORDING_LOCAL_STAGING_DIR ||
            ""
    ).trim();
    const localDir =
        configuredDir ||
        (isProductionEnv() ? "" : path.resolve(__dirname, "../../../../.gtst-recording-staging"));

    const warnBytes = Math.max(
        1,
        Number(
            process.env.RECORDING_EPHEMERAL_WARN_BYTES ||
                process.env.RECORDING_S3_STAGING_WARN_BYTES ||
                2 * 1024 * 1024 * 1024 // 2 GiB warning threshold
        )
    );
    const maxStagingBytes = Math.max(
        warnBytes,
        Number(process.env.RECORDING_EPHEMERAL_MAX_BYTES || 5 * 1024 * 1024 * 1024) // 5 GiB hard cap
    );
    const minFreeBytes = Math.max(
        0,
        Number(process.env.RECORDING_EPHEMERAL_MIN_FREE_BYTES ?? 1024 * 1024 * 1024) // 1 GiB free-disk floor
    );
    const deleteAfterArchive =
        String(
            process.env.RECORDING_DELETE_EPHEMERAL_AFTER_ARCHIVE ??
                process.env.RECORDING_DELETE_S3_AFTER_ARCHIVE ??
                "true"
        ) === "true";
    const retentionMinAgeMs = Number(
        process.env.RECORDING_EPHEMERAL_RETENTION_MIN_MS ??
            process.env.RECORDING_S3_RETENTION_MIN_MS ??
            0
    );

    return {
        s3Disabled: true,
        s3BucketConfigured,
        bucket: EPHEMERAL_BUCKET_MARKER,
        region,
        kmsKeyId,
        localDir,
        warnBytes,
        maxStagingBytes,
        minFreeBytes,
        deleteAfterArchive,
        retentionMinAgeMs
    };
}

function buildOpaqueStagingKey({ startedAt, examId, recordingId, trackType, segmentSequence, segmentId }) {
    const year = String(new Date(startedAt || Date.now()).getUTCFullYear());
    const seqStr = String(segmentSequence).padStart(6, "0");
    return `ephemeral/${year}/${examId}/${recordingId}/${trackType}/seg-${seqStr}-${segmentId}.webm.enc`;
}

class EphemeralRecordingStagingStore {
    constructor(options = {}) {
        this.s3ClientOverride = options.s3Client || null;
        this.bucketOverride = options.bucket ? String(options.bucket).trim() : "";
        this.mode = options.mode || "ephemeral";
        this.localDirOverride = options.ephemeralDir || options.localDir || "";
        this.minFreeBytesOverride =
            typeof options.minFreeBytes === "number" ? options.minFreeBytes : null;
        this.maxStagingBytesOverride =
            typeof options.maxStagingBytes === "number" ? options.maxStagingBytes : null;
        this.statfsImpl = options.statfsImpl || statfs;
        this.cachedBytesTotal = 0;
        this.lastDiskFreeBytes = null;
        this.diskPressureActive = false;
        this.stagingAlertActive = false;
        this.assertValidConfiguration();
    }

    assertValidConfiguration() {
        const cfg = getStagingConfig();

        // Hard architectural enforcement: AWS S3 MUST NOT be used for recording videos
        if (
            this.mode === "s3" ||
            Boolean(this.s3ClientOverride) ||
            (this.bucketOverride && this.bucketOverride !== EPHEMERAL_BUCKET_MARKER && this.bucketOverride !== "local-staging") ||
            Boolean(cfg.s3BucketConfigured)
        ) {
            throw createConfigError(
                "RECORDING_S3_DISABLED",
                "AWS S3 recording storage is disabled by architecture policy. PikPak is the only permanent video archive; unset S3_RECORDING_STAGING_BUCKET and use encrypted EC2 ephemeral temporary processing only."
            );
        }

        if (!isValidAwsRegion(cfg.region)) {
            throw createConfigError(
                "EPHEMERAL_STAGING_INVALID_REGION",
                `Invalid AWS_REGION configured: "${cfg.region}" (expected e.g. ap-south-1)`
            );
        }

        const effectiveDir = String(this.localDirOverride || cfg.localDir || "").trim();
        if (!effectiveDir) {
            throw createConfigError(
                "EPHEMERAL_STAGING_DIR_MISSING",
                "RECORDING_EPHEMERAL_DIR is required in production for encrypted EC2 temporary segment processing"
            );
        }

        return {
            mode: "ephemeral",
            bucket: EPHEMERAL_BUCKET_MARKER,
            region: cfg.region,
            localDir: effectiveDir,
            minFreeBytes: this.minFreeBytesOverride ?? cfg.minFreeBytes,
            maxStagingBytes: this.maxStagingBytesOverride ?? cfg.maxStagingBytes,
            warnBytes: cfg.warnBytes
        };
    }

    isS3Backend() {
        return false;
    }

    async checkDiskHealth() {
        const resolved = this.assertValidConfiguration();
        await mkdir(resolved.localDir, { recursive: true });
        let freeBytes = null;
        try {
            const fsInfo = await this.statfsImpl(resolved.localDir);
            if (fsInfo && typeof fsInfo.bavail === "number" && typeof fsInfo.bsize === "number") {
                freeBytes = fsInfo.bavail * fsInfo.bsize;
            }
        } catch {
            freeBytes = null;
        }
        this.lastDiskFreeBytes = freeBytes;
        const lowDisk = freeBytes !== null && freeBytes < resolved.minFreeBytes;
        const overCap = this.cachedBytesTotal >= resolved.maxStagingBytes;
        this.diskPressureActive = lowDisk || overCap;
        return {
            ok: !this.diskPressureActive,
            freeBytes,
            minFreeBytes: resolved.minFreeBytes,
            stagedBytes: this.cachedBytesTotal,
            maxStagingBytes: resolved.maxStagingBytes,
            diskPressureActive: this.diskPressureActive
        };
    }

    async verifyPermissions() {
        const resolved = this.assertValidConfiguration();
        try {
            await mkdir(resolved.localDir, { recursive: true });
            const probePath = path.join(resolved.localDir, `.probe-${process.pid}-${Date.now()}`);
            await writeFile(probePath, Buffer.from("ok"));
            await unlink(probePath);
        } catch (err) {
            throw createConfigError(
                "EPHEMERAL_STAGING_PERMISSION_ERROR",
                `EC2 ephemeral staging directory "${resolved.localDir}" is not writable: ${err?.message || err}`
            );
        }
        const disk = await this.checkDiskHealth();
        return {
            ok: disk.ok,
            backend: "ec2_ephemeral_encrypted",
            s3Disabled: true,
            region: resolved.region,
            localDir: resolved.localDir,
            disk
        };
    }

    async resolveLocalFile(key) {
        const resolved = this.assertValidConfiguration();
        const clean = String(key || "").replace(/^\/+/, "");
        const target = path.resolve(resolved.localDir, clean);
        const base = path.resolve(resolved.localDir) + path.sep;
        if (!target.startsWith(base)) {
            throw new Error("Invalid ephemeral staging key");
        }
        return target;
    }

    async putStagedSegment({ key, buffer }) {
        const resolved = this.assertValidConfiguration();
        const payload = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

        const disk = await this.checkDiskHealth();
        const projectedStaged = this.cachedBytesTotal + payload.length;
        const projectedLowDisk =
            disk.freeBytes !== null && disk.freeBytes - payload.length < resolved.minFreeBytes;

        if (projectedLowDisk || projectedStaged > resolved.maxStagingBytes) {
            this.diskPressureActive = true;
            throw createConfigError(
                "EPHEMERAL_DISK_PRESSURE",
                `EC2 ephemeral staging disk-pressure protection active (free=${disk.freeBytes ?? "unknown"}B, minFree=${resolved.minFreeBytes}B, projectedStaged=${projectedStaged}B, cap=${resolved.maxStagingBytes}B). Refusing to overwrite or delete unarchived segments.`
            );
        }

        const targetPath = await this.resolveLocalFile(key);
        await mkdir(path.dirname(targetPath), { recursive: true });
        await writeFile(targetPath, payload);
        this.cachedBytesTotal += payload.length;
        this.stagingAlertActive = this.cachedBytesTotal >= resolved.warnBytes;
        return {
            bucket: EPHEMERAL_BUCKET_MARKER,
            key,
            sizeBytes: payload.length,
            backend: "ephemeral"
        };
    }

    async getStagedSegment({ key }) {
        this.assertValidConfiguration();
        const targetPath = await this.resolveLocalFile(key);
        return readFile(targetPath);
    }

    async headStagedSegment({ key }) {
        this.assertValidConfiguration();
        const targetPath = await this.resolveLocalFile(key);
        const st = await stat(targetPath);
        return { exists: true, sizeBytes: st.size };
    }

    async deleteStagedSegment({ key, verifiedArchived, pikpakVerifiedAt }) {
        const cfg = getStagingConfig();
        this.assertValidConfiguration();
        if (!verifiedArchived || !pikpakVerifiedAt) {
            throw new Error("Refusing to delete ephemeral staged segment before PikPak archive verification completes");
        }
        if (cfg.retentionMinAgeMs > 0) {
            const ageMs = Date.now() - new Date(pikpakVerifiedAt).getTime();
            if (ageMs < cfg.retentionMinAgeMs) {
                return { deleted: false, reason: "retention_hold" };
            }
        }
        const targetPath = await this.resolveLocalFile(key);
        const st = await stat(targetPath).catch(() => null);
        if (st) {
            this.cachedBytesTotal = Math.max(0, this.cachedBytesTotal - st.size);
        }
        await unlink(targetPath).catch(() => {});
        const resolved = this.assertValidConfiguration();
        this.stagingAlertActive = this.cachedBytesTotal >= resolved.warnBytes;
        return { deleted: true, backend: "ephemeral" };
    }

    async measureLocalStagingBytes(dirPath = null) {
        let targetDir = dirPath;
        if (!targetDir) {
            try {
                targetDir = this.assertValidConfiguration().localDir;
            } catch {
                return 0;
            }
        }
        if (!targetDir) return 0;
        let total = 0;
        const walk = async (dir) => {
            const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
            for (const entry of entries) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) await walk(full);
                else if (entry.isFile()) {
                    const st = await stat(full).catch(() => null);
                    if (st) total += st.size;
                }
            }
        };
        await walk(targetDir);
        this.cachedBytesTotal = total;
        return total;
    }

    getTelemetry() {
        const cfg = getStagingConfig();
        let resolved = null;
        try {
            resolved = this.assertValidConfiguration();
        } catch {
            resolved = null;
        }
        return {
            backend: resolved ? "ec2_ephemeral_encrypted" : "unconfigured_fail_closed",
            s3Disabled: true,
            permanentArchive: "pikpak",
            region: cfg.region,
            encryption: cfg.kmsKeyId ? "aws:kms" : "AES-256-GCM",
            warnThresholdBytes: resolved ? resolved.warnBytes : cfg.warnBytes,
            maxStagingBytes: resolved ? resolved.maxStagingBytes : cfg.maxStagingBytes,
            minFreeBytes: resolved ? resolved.minFreeBytes : cfg.minFreeBytes,
            estimatedStagedBytes: this.cachedBytesTotal,
            diskFreeBytes: this.lastDiskFreeBytes,
            diskPressureActive: this.diskPressureActive,
            stagingGrowthAlert: this.stagingAlertActive || this.cachedBytesTotal >= cfg.warnBytes
        };
    }
}

module.exports = {
    EphemeralRecordingStagingStore,
    S3StagingStore: EphemeralRecordingStagingStore,
    EPHEMERAL_BUCKET_MARKER,
    getStagingConfig,
    buildOpaqueStagingKey,
    isValidAwsRegion
};
