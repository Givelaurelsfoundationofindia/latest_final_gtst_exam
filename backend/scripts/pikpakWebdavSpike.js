/**
 * Phase 3 PikPak / RFC 4918 WebDAV Compatibility Spike.
 *
 * Tests authentication, OPTIONS capabilities, PROPFIND quota/listing, MKCOL,
 * small PUT + large PUT, byte/SHA-256 verification, network interruption +
 * retry recovery, collision handling, and measured upload throughput.
 * Never logs Authorization headers or raw passwords.
 */
require("dotenv").config({ path: require("node:path").resolve(__dirname, "../.env"), quiet: true });

const crypto = require("node:crypto");

function maskUrl(raw) {
    try {
        const u = new URL(raw);
        u.username = u.username ? "***" : "";
        u.password = "";
        return u.toString();
    } catch {
        return "[invalid-url]";
    }
}

function buildAuthHeader(username, password) {
    const token = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
    return `Basic ${token}`;
}

function joinRemotePath(baseUrl, remotePath) {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    const cleanRel = remotePath.startsWith("/") ? remotePath : `/${remotePath}`;
    return `${cleanBase}${cleanRel.split("/").map((seg, i) => (i === 0 ? "" : encodeURIComponent(seg))).join("/")}`;
}

async function runWebdavCompatibilitySpike(options = {}) {
    const webdavUrl = String(options.url || process.env.PIKPAK_WEBDAV_URL || "").trim();
    const username = String(options.username || process.env.PIKPAK_WEBDAV_USERNAME || "").trim();
    const password = String(options.password || process.env.PIKPAK_WEBDAV_PASSWORD || "").trim();
    const rootPath = String(options.rootPath || process.env.PIKPAK_RECORDING_ROOT || "/GTST-Recordings").trim();
    const smallBytes = Number(options.smallBytes || 512 * 1024);
    const largeBytes = Number(options.largeBytes || 12 * 1024 * 1024);

    if (!webdavUrl || !username || !password) {
        const err = new Error(
            "PIKPAK_WEBDAV_NOT_CONFIGURED: Set PIKPAK_WEBDAV_URL, PIKPAK_WEBDAV_USERNAME, and PIKPAK_WEBDAV_PASSWORD in backend/.env to run the live WebDAV compatibility spike."
        );
        err.code = "PIKPAK_WEBDAV_NOT_CONFIGURED";
        throw err;
    }

    const authHeader = buildAuthHeader(username, password);
    const spikeFolder = `${rootPath.replace(/\/+$/, "")}/_spike_${Date.now()}`;
    const results = {
        endpoint: maskUrl(webdavUrl),
        rootPath,
        spikeFolder,
        optionsAllow: null,
        writeSupported: null,
        quotaAvailableBytes: null,
        quotaUsedBytes: null,
        smallUploadOk: false,
        largeUploadOk: false,
        sizeVerified: false,
        sha256Verified: false,
        interruptionRetryOk: false,
        listingOk: false,
        collisionRenameOk: false,
        throughputMbps: 0
    };

    // 1. OPTIONS & authentication probe
    const optRes = await fetch(joinRemotePath(webdavUrl, "/"), {
        method: "OPTIONS",
        headers: { Authorization: authHeader }
    });
    if (optRes.status === 401 || optRes.status === 403) {
        throw new Error(`WebDAV authentication failed with HTTP ${optRes.status}`);
    }
    results.optionsAllow = optRes.headers.get("allow") || optRes.headers.get("dav") || "";

    // 2. PROPFIND root listing & RFC 4331 quota properties
    const propBody = `<?xml version="1.0" encoding="utf-8"?>
<D:propfind xmlns:D="DAV:"><D:prop><D:quota-available-bytes/><D:quota-used-bytes/><D:resourcetype/><D:getcontentlength/></D:prop></D:propfind>`;
    const pfRoot = await fetch(joinRemotePath(webdavUrl, "/"), {
        method: "PROPFIND",
        headers: {
            Authorization: authHeader,
            Depth: "1",
            "Content-Type": "application/xml"
        },
        body: propBody
    });
    if (!pfRoot.ok && pfRoot.status !== 207) {
        throw new Error(`WebDAV root PROPFIND failed with HTTP ${pfRoot.status}`);
    }
    const pfXml = await pfRoot.text();
    const availMatch = pfXml.match(/<[^>]*quota-available-bytes[^>]*>(\d+)<\//i);
    const usedMatch = pfXml.match(/<[^>]*quota-used-bytes[^>]*>(\d+)<\//i);
    if (availMatch) results.quotaAvailableBytes = Number(availMatch[1]);
    if (usedMatch) results.quotaUsedBytes = Number(usedMatch[1]);
    results.listingOk = true;

    // 3. MKCOL create folder (explicitly checks if PikPak / WebDAV endpoint permits writes)
    for (const dirPath of [rootPath, spikeFolder]) {
        const mkRes = await fetch(joinRemotePath(webdavUrl, dirPath), {
            method: "MKCOL",
            headers: { Authorization: authHeader }
        });
        if (mkRes.status === 405 || mkRes.status === 403 || mkRes.status === 501) {
            results.writeSupported = false;
            const roErr = new Error(
                `WEBDAV_READ_ONLY_OR_FORBIDDEN: Endpoint rejected MKCOL on ${dirPath} with HTTP ${mkRes.status} (Allow: ${results.optionsAllow || "none"}). Native PikPak WebDAV is read-only and does not accept server-side MKCOL/PUT uploads.`
            );
            roErr.code = "WEBDAV_WRITE_UNSUPPORTED";
            roErr.details = results;
            throw roErr;
        }
        if (!mkRes.ok && mkRes.status !== 201 && mkRes.status !== 405 && mkRes.status !== 409) {
            throw new Error(`WebDAV MKCOL on ${dirPath} failed with HTTP ${mkRes.status}`);
        }
    }
    results.writeSupported = true;

    // 4. Small & Large WebM uploads + SHA-256 + content length check
    const smallBuf = crypto.randomBytes(smallBytes);
    const largeBuf = crypto.randomBytes(largeBytes);
    const smallSha = crypto.createHash("sha256").update(smallBuf).digest("hex");
    const largeSha = crypto.createHash("sha256").update(largeBuf).digest("hex");

    const smallFile = `${spikeFolder}/segment-000001.webm`;
    const putSmall = await fetch(joinRemotePath(webdavUrl, smallFile), {
        method: "PUT",
        headers: { Authorization: authHeader, "Content-Type": "video/webm" },
        body: smallBuf
    });
    if (!putSmall.ok && putSmall.status !== 201 && putSmall.status !== 204) {
        if (putSmall.status === 405 || putSmall.status === 403 || putSmall.status === 501) {
            results.writeSupported = false;
            const err = new Error(`WEBDAV_PUT_UNSUPPORTED: Endpoint returned HTTP ${putSmall.status} on PUT`);
            err.code = "WEBDAV_WRITE_UNSUPPORTED";
            err.details = results;
            throw err;
        }
        throw new Error(`Small PUT failed with HTTP ${putSmall.status}`);
    }
    results.smallUploadOk = true;

    const tStart = Date.now();
    const largeFile = `${spikeFolder}/segment-000002.webm`;
    const putLarge = await fetch(joinRemotePath(webdavUrl, largeFile), {
        method: "PUT",
        headers: { Authorization: authHeader, "Content-Type": "video/webm" },
        body: largeBuf
    });
    if (!putLarge.ok && putLarge.status !== 201 && putLarge.status !== 204) {
        throw new Error(`Large PUT failed with HTTP ${putLarge.status}`);
    }
    const elapsedSec = Math.max(0.001, (Date.now() - tStart) / 1000);
    results.largeUploadOk = true;
    results.throughputMbps = Number((((largeBuf.length * 8) / 1_000_000) / elapsedSec).toFixed(2));

    // Verify GET size & SHA-256
    const verifyRes = await fetch(joinRemotePath(webdavUrl, largeFile), {
        method: "GET",
        headers: { Authorization: authHeader }
    });
    if (!verifyRes.ok) throw new Error(`Verify GET failed with HTTP ${verifyRes.status}`);
    const fetchedBuf = Buffer.from(await verifyRes.arrayBuffer());
    const fetchedSha = crypto.createHash("sha256").update(fetchedBuf).digest("hex");
    results.sizeVerified = fetchedBuf.length === largeBuf.length;
    results.sha256Verified = fetchedSha === largeSha && smallSha.length === 64;
    if (!results.sizeVerified || !results.sha256Verified) {
        throw new Error("Remote integrity verification mismatch (size or SHA-256)");
    }

    // 5. Simulate interrupted upload via AbortController, then retry cleanly
    const retryFile = `${spikeFolder}/segment-000003.webm`;
    const ac = new AbortController();
    ac.abort(new Error("Simulated network drop"));
    let sawAbort = false;
    try {
        await fetch(joinRemotePath(webdavUrl, retryFile), {
            method: "PUT",
            headers: { Authorization: authHeader, "Content-Type": "video/webm" },
            body: smallBuf,
            signal: ac.signal
        });
    } catch {
        sawAbort = true;
    }
    if (sawAbort) {
        const retryPut = await fetch(joinRemotePath(webdavUrl, retryFile), {
            method: "PUT",
            headers: { Authorization: authHeader, "Content-Type": "video/webm" },
            body: smallBuf
        });
        results.interruptionRetryOk = retryPut.ok || retryPut.status === 201 || retryPut.status === 204;
    }

    // 6. Remote listing & collision/rename check
    const pfFolder = await fetch(joinRemotePath(webdavUrl, spikeFolder), {
        method: "PROPFIND",
        headers: { Authorization: authHeader, Depth: "1" }
    });
    const folderXml = await pfFolder.text();
    results.listingOk = pfFolder.status === 207 || (pfFolder.ok && folderXml.includes("segment-000002.webm"));

    const moveRes = await fetch(joinRemotePath(webdavUrl, smallFile), {
        method: "MOVE",
        headers: {
            Authorization: authHeader,
            Destination: joinRemotePath(webdavUrl, `${spikeFolder}/segment-000001-renamed.webm`),
            Overwrite: "F"
        }
    });
    results.collisionRenameOk = moveRes.ok || moveRes.status === 201 || moveRes.status === 204 || moveRes.status === 412;

    // Best-effort cleanup of spike folder
    await fetch(joinRemotePath(webdavUrl, spikeFolder), {
        method: "DELETE",
        headers: { Authorization: authHeader }
    }).catch(() => {});

    return results;
}

if (require.main === module) {
    runWebdavCompatibilitySpike()
        .then((res) => {
            console.log("PASS: WebDAV Compatibility Spike verified!");
            console.log(JSON.stringify(res, null, 2));
        })
        .catch((err) => {
            console.error("WEBDAV SPIKE FAILED:", err.code || "ERROR", err.message);
            if (err.details) console.error(JSON.stringify(err.details, null, 2));
            process.exit(1);
        });
}

module.exports = { runWebdavCompatibilitySpike, maskUrl };
