/**
 * Official PikPak / RFC 4918 WebDAV Archive Client & Quota Monitor.
 *
 * Implements strictly documented RFC 4918 HTTP WebDAV operations (`OPTIONS`,
 * `PROPFIND`, `MKCOL`, `PUT`, `GET`, `HEAD`, `MOVE`) using runtime-configurable
 * credentials. Never logs Authorization headers or raw passwords, never emits
 * public sharing URLs, and monitors monthly connected-app upload quota with
 * a configurable safety buffer (PIKPAK_QUOTA_SAFETY_PERCENT).
 */
const crypto = require("node:crypto");

class PikPakArchiveError extends Error {
    constructor(message, { code = "PIKPAK_WEBDAV_ERROR", status = 500, retryable = true } = {}) {
        super(message);
        this.code = code;
        this.status = status;
        this.retryable = retryable;
    }
}

function readPikpakEnvConfig(override = null) {
    return {
        url: String(override?.url ?? process.env.PIKPAK_WEBDAV_URL ?? "").trim(),
        username: String(override?.username ?? process.env.PIKPAK_WEBDAV_USERNAME ?? "").trim(),
        password: String(override?.password ?? process.env.PIKPAK_WEBDAV_PASSWORD ?? "").trim(),
        rootPath: String(override?.rootPath ?? process.env.PIKPAK_RECORDING_ROOT ?? "/GTST-Recordings").trim() || "/GTST-Recordings",
        uploadConcurrency: Math.max(1, Number(override?.uploadConcurrency ?? process.env.PIKPAK_UPLOAD_CONCURRENCY ?? 3)),
        retryLimit: Math.max(1, Number(override?.retryLimit ?? process.env.PIKPAK_RETRY_LIMIT ?? 10)),
        quotaSafetyPercent: Math.min(90, Math.max(1, Number(override?.quotaSafetyPercent ?? process.env.PIKPAK_QUOTA_SAFETY_PERCENT ?? 15))),
        monthlyUploadQuotaBytes: Number(override?.monthlyUploadQuotaBytes ?? process.env.PIKPAK_MONTHLY_UPLOAD_QUOTA_BYTES ?? 1024 * 1024 * 1024 * 1024), // 1 TB default baseline until verified via account spike
        storageCapacityBytes: Number(override?.storageCapacityBytes ?? process.env.PIKPAK_STORAGE_QUOTA_BYTES ?? 10 * 1024 * 1024 * 1024 * 1024), // 10 TB
        folderMode: String(override?.folderMode ?? process.env.PIKPAK_FOLDER_MODE ?? "opaque").trim().toLowerCase()
    };
}

function buildRemoteSegmentPaths({
    rootPath = "/GTST-Recordings",
    startedAt,
    examId,
    examSessionId,
    candidateId,
    registrationId,
    trackType,
    segmentSequence,
    encrypted = true,
    folderMode = "opaque"
}) {
    const year = String(new Date(startedAt || Date.now()).getUTCFullYear());
    const cleanRoot = `/${String(rootPath || "/GTST-Recordings").replace(/^\/+|\/+$/g, "")}`;
    const sessionKey = String(examSessionId || "no-session").replace(/[^a-zA-Z0-9_-]/g, "_");
    // Use opaque candidate identifier by default to avoid PII in remote paths
    const studentKey = folderMode === "registration" && registrationId
        ? String(registrationId).replace(/[^a-zA-Z0-9_-]/g, "_")
        : `cand-${String(candidateId || "unknown").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16)}`;
    const seqStr = String(segmentSequence).padStart(6, "0");
    const baseDir = `${cleanRoot}/${year}/${examId}/${sessionKey}/${studentKey}`;
    const ext = encrypted ? "webm.enc" : "webm";
    return {
        baseDir,
        trackDir: `${baseDir}/${trackType}`,
        remotePath: `${baseDir}/${trackType}/segment-${seqStr}.${ext}`,
        manifestPath: `${baseDir}/metadata.json`
    };
}

function encodeWebdavUrl(baseUrl, remotePath) {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    const cleanPath = remotePath.startsWith("/") ? remotePath : `/${remotePath}`;
    const encoded = cleanPath
        .split("/")
        .map((part, idx) => (idx === 0 ? "" : encodeURIComponent(part)))
        .join("/");
    return `${cleanBase}${encoded}`;
}

class PikPakWebdavClient {
    constructor(options = {}) {
        this.config = readPikpakEnvConfig(options);
        this.fetchImpl = options.fetchImpl || globalThis.fetch;
        this.createdDirsCache = new Set();
        this.monthlyUploadedBytes = 0;
        this.monthlyWindowStart = this.resolveMonthKey();
        this.lastQuotaProbe = { availableBytes: null, usedBytes: null, checkedAt: null };
        this.writeSupported = null;
        this.lastError = null;
    }

    resolveMonthKey() {
        const d = new Date();
        return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    }

    rollMonthWindowIfNeeded() {
        const cur = this.resolveMonthKey();
        if (cur !== this.monthlyWindowStart) {
            this.monthlyWindowStart = cur;
            this.monthlyUploadedBytes = 0;
        }
    }

    isConfigured() {
        return Boolean(this.config.url && this.config.username && this.config.password);
    }

    rotateCredentials({ url, username, password, rootPath }) {
        if (!url || !username || !password) {
            throw new PikPakArchiveError("WebDAV url, username, and password are required", {
                code: "PIKPAK_INVALID_CREDENTIALS",
                status: 400,
                retryable: false
            });
        }
        // Validate URL format without logging secret credentials
        const parsed = new URL(String(url).trim());
        if (!["http:", "https:"].includes(parsed.protocol)) {
            throw new PikPakArchiveError("WebDAV URL must use HTTP or HTTPS", {
                code: "PIKPAK_INVALID_URL",
                status: 400,
                retryable: false
            });
        }
        this.config = {
            ...this.config,
            url: String(url).trim(),
            username: String(username).trim(),
            password: String(password).trim(),
            ...(rootPath ? { rootPath: String(rootPath).trim() } : {})
        };
        this.createdDirsCache.clear();
        this.writeSupported = null;
        return this.getSanitizedStatus();
    }

    buildHeaders(extra = {}) {
        const token = Buffer.from(`${this.config.username}:${this.config.password}`, "utf8").toString("base64");
        return {
            Authorization: `Basic ${token}`,
            ...extra
        };
    }

    assertConfiguredAndWithinQuota(nextBytes = 0) {
        if (!this.isConfigured()) {
            throw new PikPakArchiveError("PikPak WebDAV credentials are not configured", {
                code: "PIKPAK_NOT_CONFIGURED",
                status: 503,
                retryable: true
            });
        }
        this.rollMonthWindowIfNeeded();
        const monthlyCap = this.config.monthlyUploadQuotaBytes;
        const safetyFactor = 1 - this.config.quotaSafetyPercent / 100;
        const safeLimitBytes = Math.floor(monthlyCap * safetyFactor);
        if (monthlyCap > 0 && this.monthlyUploadedBytes + nextBytes > safeLimitBytes) {
            throw new PikPakArchiveError(
                `PikPak monthly upload safety threshold (${100 - this.config.quotaSafetyPercent}%) reached`,
                { code: "PIKPAK_QUOTA_EXCEEDED", status: 507, retryable: false }
            );
        }
        if (
            typeof this.lastQuotaProbe.availableBytes === "number" &&
            this.lastQuotaProbe.availableBytes >= 0 &&
            nextBytes > this.lastQuotaProbe.availableBytes
        ) {
            throw new PikPakArchiveError("PikPak storage quota exhausted", {
                code: "PIKPAK_STORAGE_FULL",
                status: 507,
                retryable: false
            });
        }
    }

    async requestWebdav(remotePath, { method = "GET", headers = {}, body = undefined, timeoutMs = 45000 } = {}) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error("WebDAV request timeout")), timeoutMs);
        try {
            const res = await this.fetchImpl(encodeWebdavUrl(this.config.url, remotePath), {
                method,
                headers: this.buildHeaders(headers),
                body,
                signal: controller.signal
            });
            clearTimeout(timer);
            return res;
        } catch (err) {
            clearTimeout(timer);
            const code = err?.name === "AbortError" ? "PIKPAK_TIMEOUT" : "PIKPAK_NETWORK_ERROR";
            throw new PikPakArchiveError(`PikPak WebDAV ${method} transport error: ${err.message}`, {
                code,
                status: 502,
                retryable: true
            });
        }
    }

    async probeCapabilities() {
        if (!this.isConfigured()) {
            throw new PikPakArchiveError("PikPak WebDAV credentials are not configured", {
                code: "PIKPAK_NOT_CONFIGURED",
                status: 503,
                retryable: true
            });
        }
        const opt = await this.requestWebdav("/", { method: "OPTIONS", timeoutMs: 12000 });
        if (opt.status === 401 || opt.status === 403) {
            throw new PikPakArchiveError(`PikPak WebDAV authentication rejected (${opt.status})`, {
                code: "PIKPAK_AUTH_FAILED",
                status: opt.status,
                retryable: false
            });
        }
        const allow = opt.headers?.get?.("allow") || "";
        if (allow) {
            const methods = allow.toUpperCase().split(",").map((s) => s.trim());
            this.writeSupported = methods.includes("PUT") && methods.includes("MKCOL");
        }
        return { ok: opt.ok || opt.status === 200 || opt.status === 204, status: opt.status, allow, writeSupported: this.writeSupported };
    }

    async ensureDirectoryTree(dirPath) {
        const clean = `/${String(dirPath || "").replace(/^\/+|\/+$/g, "")}`;
        const parts = clean.split("/").filter(Boolean);
        let acc = "";
        for (const seg of parts) {
            acc += `/${seg}`;
            if (this.createdDirsCache.has(acc)) continue;
            const res = await this.requestWebdav(acc, { method: "MKCOL", timeoutMs: 12000 });
            if (res.status === 401) {
                throw new PikPakArchiveError("PikPak WebDAV authentication failed on MKCOL", {
                    code: "PIKPAK_AUTH_FAILED",
                    status: 401,
                    retryable: false
                });
            }
            if (res.status === 405 || res.status === 403 || res.status === 501) {
                // Distinguish existing directory (405 Method Not Allowed on some WebDAV servers) from read-only server
                const check = await this.requestWebdav(acc, { method: "PROPFIND", headers: { Depth: "0" }, timeoutMs: 10000 });
                if (check.status === 207 || check.ok) {
                    this.createdDirsCache.add(acc);
                    continue;
                }
                this.writeSupported = false;
                throw new PikPakArchiveError(
                    `PikPak WebDAV rejected directory creation (HTTP ${res.status}): endpoint appears read-only`,
                    { code: "WEBDAV_WRITE_UNSUPPORTED", status: res.status, retryable: false }
                );
            }
            if (!res.ok && res.status !== 201 && res.status !== 409) {
                throw new PikPakArchiveError(`WebDAV MKCOL failed (${res.status})`, {
                    code: "PIKPAK_MKCOL_FAILED",
                    status: res.status,
                    retryable: res.status >= 500
                });
            }
            this.createdDirsCache.add(acc);
        }
    }

    async headRemoteObject(remotePath) {
        if (!this.isConfigured()) {
            throw new PikPakArchiveError("PikPak WebDAV credentials are not configured", {
                code: "PIKPAK_NOT_CONFIGURED",
                status: 503,
                retryable: true
            });
        }
        const headRes = await this.requestWebdav(remotePath, { method: "HEAD", timeoutMs: 15000 });
        if (headRes.status === 404) {
            return { exists: false, sizeBytes: null };
        }
        if (headRes.status === 401 || headRes.status === 403) {
            throw new PikPakArchiveError(`PikPak WebDAV HEAD auth rejected (${headRes.status})`, {
                code: "PIKPAK_AUTH_FAILED",
                status: headRes.status,
                retryable: false
            });
        }
        if (headRes.ok) {
            const len = headRes.headers?.get?.("content-length");
            return {
                exists: true,
                sizeBytes: len !== null && len !== undefined && len !== "" ? Number(len) : null,
                etag: headRes.headers?.get?.("etag") || null
            };
        }
        // Fallback to PROPFIND Depth: 0 for WebDAV servers that reject HEAD
        const propRes = await this.requestWebdav(remotePath, {
            method: "PROPFIND",
            headers: { Depth: "0" },
            timeoutMs: 15000
        });
        if (propRes.status === 404) {
            return { exists: false, sizeBytes: null };
        }
        if (propRes.status === 207 || propRes.ok) {
            const xml = await propRes.text().catch(() => "");
            const m = xml.match(/<(?:[a-zA-Z0-9_-]+:)?getcontentlength>(\d+)<\/(?:[a-zA-Z0-9_-]+:)?getcontentlength>/i);
            return {
                exists: true,
                sizeBytes: m ? Number(m[1]) : null,
                etag: null
            };
        }
        return { exists: false, sizeBytes: null };
    }

    async probeStorageQuota(remotePath = "/") {
        if (!this.isConfigured()) {
            throw new PikPakArchiveError("PikPak WebDAV credentials are not configured", {
                code: "PIKPAK_NOT_CONFIGURED",
                status: 503,
                retryable: true
            });
        }
        const body =
            '<?xml version="1.0" encoding="utf-8"?>' +
            '<D:propfind xmlns:D="DAV:"><D:prop><D:quota-available-bytes/><D:quota-used-bytes/></D:prop></D:propfind>';
        const res = await this.requestWebdav(remotePath, {
            method: "PROPFIND",
            headers: { Depth: "0", "Content-Type": "application/xml; charset=utf-8" },
            body,
            timeoutMs: 15000
        });
        if (res.status === 401 || res.status === 403) {
            throw new PikPakArchiveError(`PikPak WebDAV quota probe auth rejected (${res.status})`, {
                code: "PIKPAK_AUTH_FAILED",
                status: res.status,
                retryable: false
            });
        }
        const xml = await res.text().catch(() => "");
        const availMatch = xml.match(/<(?:[a-zA-Z0-9_-]+:)?quota-available-bytes>(\d+)<\/(?:[a-zA-Z0-9_-]+:)?quota-available-bytes>/i);
        const usedMatch = xml.match(/<(?:[a-zA-Z0-9_-]+:)?quota-used-bytes>(\d+)<\/(?:[a-zA-Z0-9_-]+:)?quota-used-bytes>/i);
        this.lastQuotaProbe = {
            availableBytes: availMatch ? Number(availMatch[1]) : null,
            usedBytes: usedMatch ? Number(usedMatch[1]) : null,
            checkedAt: new Date().toISOString()
        };
        return {
            ok: res.status === 207 || res.ok,
            status: res.status,
            ...this.lastQuotaProbe
        };
    }

    async deleteRemoteObject(remotePath) {
        if (!this.isConfigured()) {
            throw new PikPakArchiveError("PikPak WebDAV credentials are not configured", {
                code: "PIKPAK_NOT_CONFIGURED",
                status: 503,
                retryable: true
            });
        }
        const res = await this.requestWebdav(remotePath, { method: "DELETE", timeoutMs: 20000 });
        if (res.status === 401) {
            throw new PikPakArchiveError("PikPak WebDAV authentication rejected on DELETE", {
                code: "PIKPAK_AUTH_FAILED",
                status: 401,
                retryable: false
            });
        }
        if (res.status === 405 || res.status === 403 || res.status === 501) {
            throw new PikPakArchiveError(`PikPak WebDAV rejected DELETE (${res.status})`, {
                code: "WEBDAV_DELETE_UNSUPPORTED",
                status: res.status,
                retryable: false
            });
        }
        return {
            deleted: res.ok || res.status === 200 || res.status === 204 || res.status === 404,
            status: res.status
        };
    }

    async uploadEncryptedSegment({ remotePath, trackDir, buffer, expectedEncryptedSha256, checkDuplicateBeforePut = true }) {
        const payload = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
        this.assertConfiguredAndWithinQuota(payload.length);

        await this.ensureDirectoryTree(trackDir);

        // Idempotent duplicate check: if remote object already matches size & SHA-256, skip redundant PUT
        if (checkDuplicateBeforePut && expectedEncryptedSha256) {
            const existing = await this.headRemoteObject(remotePath).catch(() => ({ exists: false }));
            if (existing?.exists && (existing.sizeBytes === null || existing.sizeBytes === payload.length)) {
                const alreadyVerified = await this.verifyRemoteObject(
                    remotePath,
                    payload.length,
                    expectedEncryptedSha256
                ).catch(() => null);
                if (alreadyVerified?.verified) {
                    this.writeSupported = true;
                    this.lastError = null;
                    return { ...alreadyVerified, duplicateSkipped: true };
                }
            }
        }

        const putRes = await this.requestWebdav(remotePath, {
            method: "PUT",
            headers: { "Content-Type": "application/octet-stream" },
            body: payload,
            timeoutMs: 90000
        });
        if (putRes.status === 401) {
            throw new PikPakArchiveError("PikPak WebDAV authentication invalid during upload", {
                code: "PIKPAK_AUTH_FAILED",
                status: 401,
                retryable: false
            });
        }
        if (putRes.status === 507) {
            throw new PikPakArchiveError("PikPak storage/upload quota exceeded", {
                code: "PIKPAK_QUOTA_EXCEEDED",
                status: 507,
                retryable: false
            });
        }
        if (putRes.status === 405 || putRes.status === 403 || putRes.status === 501) {
            this.writeSupported = false;
            throw new PikPakArchiveError(`PikPak WebDAV rejected PUT upload (${putRes.status})`, {
                code: "WEBDAV_WRITE_UNSUPPORTED",
                status: putRes.status,
                retryable: false
            });
        }
        if (!putRes.ok && putRes.status !== 201 && putRes.status !== 204) {
            throw new PikPakArchiveError(`PikPak WebDAV upload failed with HTTP ${putRes.status}`, {
                code: "PIKPAK_PUT_FAILED",
                status: putRes.status,
                retryable: putRes.status >= 500 || putRes.status === 429
            });
        }

        // Strict verification: verify uploaded size & SHA-256 before reporting ARCHIVED
        const verified = await this.verifyRemoteObject(remotePath, payload.length, expectedEncryptedSha256);
        this.monthlyUploadedBytes += payload.length;
        this.writeSupported = true;
        this.lastError = null;
        return verified;
    }

    async verifyRemoteObject(remotePath, expectedSizeBytes, expectedSha256Hex) {
        const getRes = await this.requestWebdav(remotePath, { method: "GET", timeoutMs: 60000 });
        if (!getRes.ok) {
            throw new PikPakArchiveError(`Remote verify GET failed (${getRes.status})`, {
                code: "PIKPAK_VERIFY_FAILED",
                status: getRes.status,
                retryable: true
            });
        }
        const remoteBuf = Buffer.from(await getRes.arrayBuffer());
        if (remoteBuf.length !== expectedSizeBytes) {
            throw new PikPakArchiveError(
                `Remote byte count mismatch: expected=${expectedSizeBytes} got=${remoteBuf.length}`,
                { code: "PIKPAK_SIZE_MISMATCH", status: 502, retryable: true }
            );
        }
        const remoteSha = crypto.createHash("sha256").update(remoteBuf).digest("hex");
        if (expectedSha256Hex && remoteSha !== expectedSha256Hex) {
            throw new PikPakArchiveError("Remote SHA-256 verification failed", {
                code: "PIKPAK_CHECKSUM_MISMATCH",
                status: 502,
                retryable: true
            });
        }
        return {
            verified: true,
            sizeBytes: remoteBuf.length,
            sha256Checksum: remoteSha
        };
    }

    async downloadEncryptedSegment(remotePath) {
        if (!this.isConfigured()) {
            throw new PikPakArchiveError("PikPak WebDAV credentials are not configured", {
                code: "PIKPAK_NOT_CONFIGURED",
                status: 503,
                retryable: true
            });
        }
        const res = await this.requestWebdav(remotePath, { method: "GET", timeoutMs: 60000 });
        if (!res.ok) {
            throw new PikPakArchiveError(`PikPak download failed (${res.status})`, {
                code: "PIKPAK_DOWNLOAD_FAILED",
                status: res.status,
                retryable: res.status >= 500
            });
        }
        return Buffer.from(await res.arrayBuffer());
    }

    async writeSessionManifest({ manifestPath, baseDir, manifest }) {
        this.assertConfiguredAndWithinQuota(0);
        await this.ensureDirectoryTree(baseDir);
        const body = Buffer.from(JSON.stringify(manifest, null, 2), "utf8");
        const res = await this.requestWebdav(manifestPath, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body,
            timeoutMs: 20000
        });
        return res.ok || res.status === 201 || res.status === 204;
    }

    getQuotaStatus() {
        this.rollMonthWindowIfNeeded();
        const monthlyCap = this.config.monthlyUploadQuotaBytes;
        const safetyThresholdBytes = Math.floor(monthlyCap * (1 - this.config.quotaSafetyPercent / 100));
        const pctUsed = monthlyCap > 0 ? Number(((this.monthlyUploadedBytes / monthlyCap) * 100).toFixed(2)) : 0;
        const warningTriggered = this.monthlyUploadedBytes >= Math.floor(safetyThresholdBytes * 0.9);
        const exceeded = monthlyCap > 0 && this.monthlyUploadedBytes >= safetyThresholdBytes;
        return {
            configured: this.isConfigured(),
            month: this.monthlyWindowStart,
            monthlyUploadQuotaBytes: monthlyCap,
            monthlyUploadedBytes: this.monthlyUploadedBytes,
            safetyReservePercent: this.config.quotaSafetyPercent,
            safeCeilingBytes: safetyThresholdBytes,
            storageCapacityBytes: this.config.storageCapacityBytes,
            percentUsed: pctUsed,
            warningTriggered,
            exceeded,
            writeSupported: this.writeSupported
        };
    }

    getSanitizedStatus() {
        return {
            configured: this.isConfigured(),
            rootPath: this.config.rootPath,
            folderMode: this.config.folderMode,
            uploadConcurrency: this.config.uploadConcurrency,
            retryLimit: this.config.retryLimit,
            quota: this.getQuotaStatus(),
            lastError: this.lastError
        };
    }
}

module.exports = {
    PikPakWebdavClient,
    PikPakArchiveError,
    readPikpakEnvConfig,
    buildRemoteSegmentPaths
};
