#!/usr/bin/env node
/**
 * Phase 1 — PikPak WebDAV Upload Capability Verifier (10-Point Spike)
 *
 * Tests an approved PikPak test account via RFC 4918 WebDAV without ever
 * printing credentials, passwords, or Authorization headers.
 *
 * Required environment variables:
 *   PIKPAK_WEBDAV_URL
 *   PIKPAK_WEBDAV_USERNAME
 *   PIKPAK_WEBDAV_PASSWORD
 * Optional:
 *   PIKPAK_RECORDING_ROOT (default: /GTST-Recordings)
 *   PIKPAK_SPIKE_LARGE_BYTES (default: 5242880 = 5 MiB)
 *
 * Exit codes:
 *   0 — All 10 checks passed (`PIKPAK_UPLOAD_VERIFIED`)
 *   2 — Missing credentials or read-only/unsupported upload (`PIKPAK_UPLOAD_BLOCKED`)
 *   1 — Unexpected verification failure
 */
const crypto = require("node:crypto");
const path = require("node:path");

// Load backend/.env if present (never prints values)
try {
    require("dotenv").config({ path: path.resolve(__dirname, "../.env") });
} catch {
    // dotenv optional
}

const { PikPakWebdavClient } = require("../src/modules/recording/recording.pikpak");

async function runPikpakCapabilitySpike(options = {}) {
    const client = options.client || new PikPakWebdavClient(options.pikpakOptions);
    const largeBytes = Number(options.largeBytes ?? process.env.PIKPAK_SPIKE_LARGE_BYTES ?? 5 * 1024 * 1024);
    const runId = `spike-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const testDir = `${client.config.rootPath.replace(/\/+$/, "")}/_capability_spike/${runId}`;
    const smallPath = `${testDir}/small-test.webm`;
    const largePath = `${testDir}/large-test.webm`;
    const retryPath = `${testDir}/retry-test.webm`;

    const report = {
        status: "PIKPAK_UPLOAD_BLOCKED",
        checkedAt: new Date().toISOString(),
        configured: client.isConfigured(),
        rootPath: client.config.rootPath,
        checks: {
            "1_authentication": { passed: false },
            "2_directory_creation": { passed: false },
            "3_webdav_put_upload": { passed: false },
            "4_large_webm_upload": { passed: false },
            "5_interrupted_upload_retry": { passed: false },
            "6_duplicate_upload_handling": { passed: false },
            "7_download_readback": { passed: false },
            "8_sha256_verification": { passed: false },
            "9_quota_storage_reporting": { passed: false },
            "10_disposable_file_deletion": { passed: false }
        },
        blockerReason: null
    };

    if (!client.isConfigured()) {
        report.blockerReason =
            "PIKPAK_WEBDAV_URL, PIKPAK_WEBDAV_USERNAME, and PIKPAK_WEBDAV_PASSWORD are not configured in the environment. Live PikPak upload capability cannot be assumed.";
        return report;
    }

    try {
        // 1. Authentication & OPTIONS capability probe
        const cap = await client.probeCapabilities();
        report.checks["1_authentication"] = {
            passed: Boolean(cap.ok),
            httpStatus: cap.status,
            allowHeader: cap.allow || null,
            writeSupported: cap.writeSupported
        };
        if (cap.writeSupported === false) {
            report.blockerReason = `WebDAV OPTIONS Allow header (${cap.allow}) indicates read-only endpoint without PUT/MKCOL support.`;
            return report;
        }

        // 2. Directory creation (MKCOL)
        await client.ensureDirectoryTree(testDir);
        report.checks["2_directory_creation"] = { passed: true, testDir };

        // 3. Small WebDAV PUT upload
        const smallBuf = Buffer.concat([
            Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), // EBML/WebM header magic
            crypto.randomBytes(4096)
        ]);
        const smallSha = crypto.createHash("sha256").update(smallBuf).digest("hex");
        const smallRes = await client.uploadEncryptedSegment({
            remotePath: smallPath,
            trackDir: testDir,
            buffer: smallBuf,
            expectedEncryptedSha256: smallSha,
            checkDuplicateBeforePut: false
        });
        report.checks["3_webdav_put_upload"] = {
            passed: Boolean(smallRes.verified),
            sizeBytes: smallRes.sizeBytes
        };

        // 4. Large WebM upload
        const largeBuf = Buffer.concat([
            Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
            crypto.randomBytes(Math.max(65536, largeBytes - 4))
        ]);
        const largeSha = crypto.createHash("sha256").update(largeBuf).digest("hex");
        const t0 = Date.now();
        const largeRes = await client.uploadEncryptedSegment({
            remotePath: largePath,
            trackDir: testDir,
            buffer: largeBuf,
            expectedEncryptedSha256: largeSha,
            checkDuplicateBeforePut: false
        });
        const elapsedMs = Math.max(1, Date.now() - t0);
        report.checks["4_large_webm_upload"] = {
            passed: Boolean(largeRes.verified),
            sizeBytes: largeRes.sizeBytes,
            elapsedMs,
            throughputMbps: Number((((largeRes.sizeBytes * 8) / (elapsedMs / 1000)) / 1e6).toFixed(2))
        };

        // 5. Interrupted upload & retry (simulate transient interruption on first PUT attempt)
        const retryBuf = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), crypto.randomBytes(8192)]);
        const retrySha = crypto.createHash("sha256").update(retryBuf).digest("hex");
        const origFetch = client.fetchImpl;
        let injectedAbort = false;
        client.fetchImpl = async (url, init) => {
            if (!injectedAbort && init?.method === "PUT" && String(url).includes("retry-test.webm")) {
                injectedAbort = true;
                throw new Error("Simulated transient network reset during PUT");
            }
            return origFetch(url, init);
        };
        let firstAttemptFailed = false;
        try {
            await client.uploadEncryptedSegment({
                remotePath: retryPath,
                trackDir: testDir,
                buffer: retryBuf,
                expectedEncryptedSha256: retrySha,
                checkDuplicateBeforePut: false
            });
        } catch (err) {
            firstAttemptFailed = Boolean(err?.retryable);
        } finally {
            client.fetchImpl = origFetch;
        }
        const retryRecovered = await client.uploadEncryptedSegment({
            remotePath: retryPath,
            trackDir: testDir,
            buffer: retryBuf,
            expectedEncryptedSha256: retrySha,
            checkDuplicateBeforePut: true
        });
        report.checks["5_interrupted_upload_retry"] = {
            passed: firstAttemptFailed && Boolean(retryRecovered.verified),
            firstAttemptFailedRetryable: firstAttemptFailed,
            recoveredAfterRetry: Boolean(retryRecovered.verified)
        };

        // 6. Duplicate upload handling (re-uploading identical smallPath skips redundant PUT)
        const dupRes = await client.uploadEncryptedSegment({
            remotePath: smallPath,
            trackDir: testDir,
            buffer: smallBuf,
            expectedEncryptedSha256: smallSha,
            checkDuplicateBeforePut: true
        });
        report.checks["6_duplicate_upload_handling"] = {
            passed: Boolean(dupRes.verified && dupRes.duplicateSkipped),
            duplicateSkipped: Boolean(dupRes.duplicateSkipped)
        };

        // 7 & 8. Download read-back & SHA-256 verification
        const downloaded = await client.downloadEncryptedSegment(smallPath);
        const downloadedSha = crypto.createHash("sha256").update(downloaded).digest("hex");
        report.checks["7_download_readback"] = {
            passed: downloaded.length === smallBuf.length,
            expectedBytes: smallBuf.length,
            actualBytes: downloaded.length
        };
        report.checks["8_sha256_verification"] = {
            passed: downloadedSha === smallSha,
            sha256Matches: downloadedSha === smallSha
        };

        // 9. Quota and storage reporting
        const quotaProbe = await client.probeStorageQuota(client.config.rootPath);
        report.checks["9_quota_storage_reporting"] = {
            passed: Boolean(quotaProbe.ok),
            httpStatus: quotaProbe.status,
            availableBytes: quotaProbe.availableBytes,
            usedBytes: quotaProbe.usedBytes,
            clientQuota: client.getQuotaStatus()
        };

        // 10. Disposable file deletion cleanup
        const delSmall = await client.deleteRemoteObject(smallPath);
        const delLarge = await client.deleteRemoteObject(largePath);
        const delRetry = await client.deleteRemoteObject(retryPath);
        await client.deleteRemoteObject(testDir).catch(() => {});
        const afterDelete = await client.headRemoteObject(smallPath).catch(() => ({ exists: false }));
        report.checks["10_disposable_file_deletion"] = {
            passed: Boolean(delSmall.deleted && delLarge.deleted && delRetry.deleted && !afterDelete.exists),
            deletedFiles: 3,
            verifiedRemoved: !afterDelete.exists
        };

        const allPassed = Object.values(report.checks).every((c) => c.passed);
        report.status = allPassed ? "PIKPAK_UPLOAD_VERIFIED" : "PIKPAK_UPLOAD_BLOCKED";
        if (!allPassed) {
            report.blockerReason = "One or more PikPak WebDAV capability checks failed.";
        }
        return report;
    } catch (err) {
        report.status = "PIKPAK_UPLOAD_BLOCKED";
        report.blockerReason = `${err?.code || "PIKPAK_ERROR"}: ${err?.message || String(err)}`;
        return report;
    }
}

if (require.main === module) {
    runPikpakCapabilitySpike()
        .then((res) => {
            console.log(JSON.stringify(res, null, 2));
            process.exit(res.status === "PIKPAK_UPLOAD_VERIFIED" ? 0 : 2);
        })
        .catch((err) => {
            console.error("PIKPAK_SPIKE_FATAL:", err?.message || err);
            process.exit(1);
        });
}

module.exports = { runPikpakCapabilitySpike };
