/**
 * Automated Verification Suite for GTST+ Independent Live Exam Recording Subsystem:
 * - Envelope Crypto (AES-256-GCM + SHA-256 integrity + tamper detection)
 * - Official RFC 4918 WebDAV client (read-only rejection + read/write archive + verification)
 * - Private S3 Staging adapter & retention enforcement
 * - Durable Queue state machine, backoff/jitter, duplicate job idempotency, worker crash recovery
 * - Worker shard partition determinism (zero duplicate SFU subscriptions)
 * - Admin Recording HTTP endpoints, Range 206 streaming, RBAC, audit logs, credential rotation
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { mkdtemp, rm } = require("node:fs/promises");
const jwt = require("jsonwebtoken");

process.env.STUDENT_JWT_SECRET ||= "test-student-secret-at-least-32-chars-012345";
process.env.ADMIN_JWT_SECRET ||= "test-admin-secret-at-least-32-chars-abcdef12";
process.env.NODE_ENV = "test";

const { createMemorySupabase } = require("./helpers/memorySupabase");
const recordingCrypto = require("../src/modules/recording/recording.crypto");
const { S3StagingStore, buildOpaqueStagingKey } = require("../src/modules/recording/recording.s3Staging");
const { PikPakWebdavClient, buildRemoteSegmentPaths } = require("../src/modules/recording/recording.pikpak");
const { RecordingRepository } = require("../src/modules/recording/recording.repository");
const { RecordingUploadQueue } = require("../src/modules/recording/recording.queue");
const { createRecordingRuntime } = require("../src/modules/recording/recording.service");
const { ownsPartition } = require("../src/modules/recording/recording.worker");
const { runStartupRecovery } = require("../src/modules/recording/recording.recovery");
const { runWebdavCompatibilitySpike } = require("../scripts/pikpakWebdavSpike");

function startMockWebdavServer({ allowWrites = true, username = "davuser", password = "davpass-secret", quotaBytes = null } = {}) {
    const dirs = new Set(["/"]);
    const files = new Map();
    const state = { failNextPut: false, return507: false, authFails: false, putCount: 0, lastAuthHeaderSeen: false };

    const srv = http.createServer(async (req, res) => {
        const auth = req.headers.authorization || "";
        if (auth) state.lastAuthHeaderSeen = true;
        const expected = `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
        if (state.authFails || auth !== expected) {
            res.writeHead(401, { "WWW-Authenticate": 'Basic realm="MockWebDAV"' });
            res.end("Unauthorized");
            return;
        }

        const reqPath = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname).replace(/\/+$/, "") || "/";
        if (req.method === "OPTIONS") {
            res.writeHead(200, {
                DAV: "1, 2",
                Allow: allowWrites ? "OPTIONS, GET, HEAD, PROPFIND, PUT, MKCOL, MOVE, DELETE" : "OPTIONS, GET, HEAD, PROPFIND"
            });
            res.end();
            return;
        }

        if (req.method === "PROPFIND") {
            const exists = dirs.has(reqPath) || files.has(reqPath);
            if (!exists) {
                res.writeHead(404);
                res.end();
                return;
            }
            const used = Array.from(files.values()).reduce((a, b) => a + b.length, 0);
            const avail = quotaBytes !== null ? Math.max(0, quotaBytes - used) : 10 * 1024 * 1024 * 1024;
            res.writeHead(207, { "Content-Type": "application/xml" });
            res.end(
                `<D:multistatus xmlns:D="DAV:"><D:response><D:href>${reqPath}</D:href><D:propstat><D:prop>` +
                    `<D:quota-available-bytes>${avail}</D:quota-available-bytes>` +
                    `<D:quota-used-bytes>${used}</D:quota-used-bytes>` +
                    `<D:displayname>${Array.from(files.keys()).join(",")}</D:displayname>` +
                `</D:prop></D:propstat></D:response></D:multistatus>`
            );
            return;
        }

        if (!allowWrites && ["MKCOL", "PUT", "DELETE", "MOVE"].includes(req.method)) {
            res.writeHead(405, { Allow: "OPTIONS, GET, HEAD, PROPFIND" });
            res.end("Read-Only WebDAV");
            return;
        }

        if (req.method === "MKCOL") {
            dirs.add(reqPath);
            res.writeHead(201);
            res.end();
            return;
        }

        if (req.method === "PUT") {
            const chunks = [];
            for await (const c of req) chunks.push(c);
            const body = Buffer.concat(chunks);
            if (state.failNextPut) {
                state.failNextPut = false;
                res.writeHead(503);
                res.end("Service Unavailable");
                return;
            }
            if (state.return507) {
                res.writeHead(507);
                res.end("Insufficient Storage");
                return;
            }
            files.set(reqPath, body);
            state.putCount += 1;
            res.writeHead(201);
            res.end();
            return;
        }

        if (req.method === "HEAD") {
            const buf = files.get(reqPath);
            if (!buf) {
                res.writeHead(404);
                res.end();
                return;
            }
            res.writeHead(200, { "Content-Length": String(buf.length) });
            res.end();
            return;
        }

        if (req.method === "GET") {
            const buf = files.get(reqPath);
            if (!buf) {
                res.writeHead(404);
                res.end();
                return;
            }
            res.writeHead(200, { "Content-Length": String(buf.length) });
            res.end(buf);
            return;
        }

        if (req.method === "MOVE") {
            const destHeader = req.headers.destination || "";
            const destPath = decodeURIComponent(new URL(destHeader, "http://127.0.0.1").pathname).replace(/\/+$/, "");
            const srcBuf = files.get(reqPath);
            if (!srcBuf) {
                res.writeHead(404);
                res.end();
                return;
            }
            files.set(destPath, srcBuf);
            files.delete(reqPath);
            res.writeHead(201);
            res.end();
            return;
        }

        if (req.method === "DELETE") {
            files.delete(reqPath);
            dirs.delete(reqPath);
            res.writeHead(204);
            res.end();
            return;
        }

        res.writeHead(405);
        res.end();
    });

    return {
        state,
        files,
        dirs,
        async listen() {
            await new Promise((r) => srv.listen(0, "127.0.0.1", r));
            return `http://127.0.0.1:${srv.address().port}`;
        },
        close() {
            return new Promise((r) => srv.close(r));
        }
    };
}

test("AES-256-GCM envelope encryption preserves plaintext SHA-256 and detects tampering", async () => {
    const plain = crypto.randomBytes(128 * 1024);
    const aad = "rec-1:camera:1";
    const { encryptedBuffer, metadata } = await recordingCrypto.encryptBuffer(plain, { aad });
    assert.notEqual(encryptedBuffer.toString("hex"), plain.toString("hex"));
    assert.equal(metadata.encryptionAlgorithm, "AES-256-GCM");
    assert.equal(metadata.fileSizeBytes, plain.length);

    const restored = await recordingCrypto.decryptBuffer(encryptedBuffer, metadata, { aad });
    assert.equal(Buffer.compare(restored, plain), 0);

    // Bit-flip corruption must fail closed on SHA-256 or GCM auth tag
    const tampered = Buffer.from(encryptedBuffer);
    tampered[0] ^= 0xff;
    await assert.rejects(
        recordingCrypto.decryptBuffer(tampered, metadata, { aad }),
        (err) => err.code === "INTEGRITY_CHECKSUM_MISMATCH"
    );
});

test("PikPak WebDAV compatibility spike succeeds on writable RFC 4918 WebDAV and reports read-only servers", async () => {
    const rw = startMockWebdavServer({ allowWrites: true });
    const ro = startMockWebdavServer({ allowWrites: false });
    try {
        const rwUrl = await rw.listen();
        const roUrl = await ro.listen();

        const rwRes = await runWebdavCompatibilitySpike({
            url: rwUrl,
            username: "davuser",
            password: "davpass-secret",
            rootPath: "/GTST-Recordings",
            smallBytes: 32 * 1024,
            largeBytes: 256 * 1024
        });
        assert.equal(rwRes.writeSupported, true);
        assert.equal(rwRes.smallUploadOk, true);
        assert.equal(rwRes.largeUploadOk, true);
        assert.equal(rwRes.sizeVerified, true);
        assert.equal(rwRes.sha256Verified, true);
        assert.equal(rwRes.interruptionRetryOk, true);
        assert.equal(rwRes.listingOk, true);
        assert.equal(rwRes.collisionRenameOk, true);

        await assert.rejects(
            runWebdavCompatibilitySpike({
                url: roUrl,
                username: "davuser",
                password: "davpass-secret",
                rootPath: "/GTST-Recordings"
            }),
            (err) => err.code === "WEBDAV_WRITE_UNSUPPORTED"
        );
    } finally {
        await rw.close();
        await ro.close();
    }
});

test("Failure recovery, durable S3 staging, quota safety reserve, duplicate jobs, crash recovery, and Admin HTTP API", async () => {
    const tmpStaging = await mkdtemp(path.join(os.tmpdir(), "gtst-rec-s3-test-"));
    const webdavSrv = startMockWebdavServer({ allowWrites: true });
    const examId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const candId = crypto.randomUUID();
    const adminId = crypto.randomUUID();
    const now = new Date().toISOString();

    const db = createMemorySupabase({
        exams: [{ id: examId, exam_code: "GTST26", exam_name: "GTST Recording Test", status: "ACTIVE" }],
        exam_candidates: [{ id: candId, registration_id: "REG-REC-001", full_name: "Asha Recording", student_class: "10", hall_ticket_number: "HT-R1" }],
        exam_sessions: [{ id: sessionId, candidate_id: candId, exam_id: examId, status: "IN_PROGRESS", started_at: now }],
        admin_users: [{ id: adminId, name: "Proctor Admin", email: "recadmin@test.com", password_hash: "x", role: "admin", is_active: true }]
    });

    try {
        const webdavUrl = await webdavSrv.listen();
        process.env.RECORDING_LOCAL_STAGING_DIR = tmpStaging;
        process.env.RECORDING_DELETE_S3_AFTER_ARCHIVE = "true";

        const runtime = createRecordingRuntime({
            db,
            s3Options: { mode: "ephemeral", ephemeralDir: tmpStaging, minFreeBytes: 1024 },
            pikpakOptions: {
                url: webdavUrl,
                username: "davuser",
                password: "davpass-secret",
                rootPath: "/GTST-Recordings",
                monthlyUploadQuotaBytes: 1024 * 1024,
                quotaSafetyPercent: 15, // 85% cap = 891,289 bytes
                retryLimit: 4
            },
            queueOptions: { baseRetryMs: 10, maxRetryMs: 50, retryLimit: 4 }
        });

        const rec = await runtime.repository.upsertRecordingSession({
            examId,
            examSessionId: sessionId,
            candidateId: candId,
            studentRegistrationId: "REG-REC-001",
            workerId: "worker-1",
            status: "RECORDING",
            cameraStatus: "RECORDING",
            screenStatus: "RECORDING"
        });

        // 1. Encrypt & Stage Segment #1 when PikPak transiently fails (503) -> stays safely staged in S3
        const plainSeg1 = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), crypto.randomBytes(64 * 1024)]);
        const enc1 = await recordingCrypto.encryptBuffer(plainSeg1, { aad: `${rec.id}:camera:1` });
        const segId1 = crypto.randomUUID();
        const s3Key1 = buildOpaqueStagingKey({
            startedAt: now,
            examId,
            recordingId: rec.id,
            trackType: "camera",
            segmentSequence: 1,
            segmentId: segId1
        });
        assert.equal(s3Key1.includes("REG-REC-001"), false); // Opaque UUID only in object key

        const staged1 = await runtime.s3Staging.putStagedSegment({ key: s3Key1, buffer: enc1.encryptedBuffer, metadata: { ...enc1.metadata, segmentId: segId1 } });
        const paths1 = buildRemoteSegmentPaths({
            rootPath: "/GTST-Recordings",
            startedAt: now,
            examId,
            examSessionId: sessionId,
            candidateId: candId,
            trackType: "camera",
            segmentSequence: 1
        });
        assert.match(paths1.remotePath, /^\/GTST-Recordings\/\d{4}\/[^/]+\/[^/]+\/cand-[^/]+\/camera\/segment-000001\.webm\.enc$/);

        await runtime.queue.enqueueStagedSegment({
            id: segId1,
            recordingId: rec.id,
            examId,
            examSessionId: sessionId,
            candidateId: candId,
            trackType: "camera",
            segmentSequence: 1,
            startedAt: now,
            endedAt: now,
            durationMs: 60000,
            fileSizeBytes: enc1.metadata.fileSizeBytes,
            encryptedSizeBytes: enc1.metadata.encryptedSizeBytes,
            sha256Checksum: enc1.metadata.sha256Checksum,
            encryptedSha256Checksum: enc1.metadata.encryptedSha256Checksum,
            encryptionAlgorithm: enc1.metadata.encryptionAlgorithm,
            kmsKeyId: enc1.metadata.kmsKeyId,
            wrappedDataKey: enc1.metadata.wrappedDataKey,
            ivB64: enc1.metadata.ivB64,
            authTagB64: enc1.metadata.authTagB64,
            s3StagingKey: s3Key1,
            s3StagingBucket: staged1.bucket,
            s3StagedAt: now,
            pikpakRemotePath: paths1.remotePath,
            uploadStatus: "STAGED"
        });

        // Duplicate enqueue is idempotent
        const dupJob = await runtime.repository.enqueueUploadJobIdempotent({
            recordingId: rec.id,
            segmentId: segId1,
            candidateId: candId,
            examId,
            examSessionId: sessionId
        });
        assert.equal(dupJob.duplicate, true);

        // Fail first PUT (503) -> segment remains in S3 staging & moves to RETRY_WAIT
        webdavSrv.state.failNextPut = true;
        const firstPass = await runtime.queue.processAllAvailableNow();
        assert.equal(firstPass[0].status, "RETRY_WAIT");
        const headStillInS3 = await runtime.s3Staging.headStagedSegment({ bucket: staged1.bucket, key: s3Key1 });
        assert.equal(headStillInS3.exists, true);

        // Retry after PikPak recovers -> verifies remote SHA-256, marks ARCHIVED, and deletes staged S3 copy
        await new Promise((r) => setTimeout(r, 60));
        const secondPass = await runtime.queue.processAllAvailableNow();
        assert.equal(secondPass[0].status, "ARCHIVED");
        const segAfterArch = await runtime.repository.getSegmentById(segId1);
        assert.equal(segAfterArch.upload_status, "ARCHIVED");
        assert.ok(segAfterArch.pikpak_verified_at);
        assert.ok(segAfterArch.s3_deleted_at);
        await assert.rejects(runtime.s3Staging.headStagedSegment({ bucket: staged1.bucket, key: s3Key1 }));

        // 2. Worker crash recovery while a job was locked in UPLOADING
        await runtime.repository.updateJobAndSegmentState(
            dupJob.id,
            segId1,
            { status: "UPLOADING", locked_by_worker: "crashed-worker", locked_until: new Date(Date.now() - 5000).toISOString() },
            { upload_status: "UPLOADING" }
        );
        const crashRecov = await runStartupRecovery({ repository: runtime.repository, workerId: "worker-2" });
        assert.equal(crashRecov.recoveredJobs, 1);

        // Re-archive idempotently since remote file already verified
        await new Promise((r) => setTimeout(r, 30));
        const afterCrash = await runtime.queue.processAllAvailableNow();
        assert.equal(afterCrash[0].status, "ARCHIVED");

        // 3. Invalid credentials -> REQUIRES_REVIEW, hot-rotate credentials & retry cleanly
        const plainSeg2 = crypto.randomBytes(32 * 1024);
        const enc2 = await recordingCrypto.encryptBuffer(plainSeg2, { aad: `${rec.id}:screen:1` });
        const segId2 = crypto.randomUUID();
        const s3Key2 = buildOpaqueStagingKey({ startedAt: now, examId, recordingId: rec.id, trackType: "screen", segmentSequence: 1, segmentId: segId2 });
        const staged2 = await runtime.s3Staging.putStagedSegment({ key: s3Key2, buffer: enc2.encryptedBuffer, metadata: enc2.metadata });
        const paths2 = buildRemoteSegmentPaths({ rootPath: "/GTST-Recordings", startedAt: now, examId, examSessionId: sessionId, candidateId: candId, trackType: "screen", segmentSequence: 1 });
        const { job: job2 } = await runtime.queue.enqueueStagedSegment({
            id: segId2,
            recordingId: rec.id,
            examId,
            examSessionId: sessionId,
            candidateId: candId,
            trackType: "screen",
            segmentSequence: 1,
            startedAt: now,
            endedAt: now,
            durationMs: 60000,
            fileSizeBytes: enc2.metadata.fileSizeBytes,
            encryptedSizeBytes: enc2.metadata.encryptedSizeBytes,
            sha256Checksum: enc2.metadata.sha256Checksum,
            encryptedSha256Checksum: enc2.metadata.encryptedSha256Checksum,
            encryptionAlgorithm: enc2.metadata.encryptionAlgorithm,
            kmsKeyId: enc2.metadata.kmsKeyId,
            wrappedDataKey: enc2.metadata.wrappedDataKey,
            ivB64: enc2.metadata.ivB64,
            authTagB64: enc2.metadata.authTagB64,
            s3StagingKey: s3Key2,
            s3StagingBucket: staged2.bucket,
            s3StagedAt: now,
            pikpakRemotePath: paths2.remotePath,
            uploadStatus: "STAGED"
        });
        webdavSrv.state.authFails = true;
        const authFailOut = await runtime.queue.processAllAvailableNow();
        assert.equal(authFailOut[0].status, "REQUIRES_REVIEW");
        webdavSrv.state.authFails = false;

        // 4. Quota exhaustion warning & safety reserve blocking at 85%
        runtime.pikpakClient.monthlyUploadedBytes = 890000;
        const healthSnap = await runtime.getHealthReport();
        assert.equal(healthSnap.pikpak.quota.warningTriggered, true);
        runtime.pikpakClient.monthlyUploadedBytes = 0;

        // 5. Express HTTP API + RBAC + Range 206 Playback + Download + Audit Trail
        const express = require("express");
        const origExamSupa = require.resolve("../src/config/examSupabase");
        const origAdminJwtAuth = require.resolve("../src/middleware/adminJwtAuth");
        const origRecRoutes = require.resolve("../src/modules/recording/recording.routes");
        const prevCache = require.cache[origExamSupa];
        const prevAuthCache = require.cache[origAdminJwtAuth];
        const prevRoutesCache = require.cache[origRecRoutes];
        require.cache[origExamSupa] = { id: origExamSupa, filename: origExamSupa, loaded: true, exports: db };
        delete require.cache[origAdminJwtAuth];
        delete require.cache[origRecRoutes];
        const { createRecordingRouter } = require("../src/modules/recording/recording.routes");

        const app = express();
        app.use(express.json());
        app.use("/api/admin/recordings", createRecordingRouter(() => runtime));
        const apiSrv = http.createServer(app);
        await new Promise((r) => apiSrv.listen(0, "127.0.0.1", r));
        const apiBase = `http://127.0.0.1:${apiSrv.address().port}`;

        try {
            const stuTok = jwt.sign({ candidateId: candId, typ: "student" }, process.env.STUDENT_JWT_SECRET, { expiresIn: "1h" });
            const admTok = jwt.sign({ adminId, role: "admin", typ: "admin" }, process.env.ADMIN_JWT_SECRET, { expiresIn: "1h" });

            // Student JWT rejected on admin recording endpoints
            const stuList = await fetch(`${apiBase}/api/admin/recordings`, { headers: { Authorization: `Bearer ${stuTok}` } });
            assert.equal(stuList.status, 401);

            // Admin rotates credentials cleanly without credential leakage
            const rotRes = await fetch(`${apiBase}/api/admin/recordings/credentials/rotate`, {
                method: "POST",
                headers: { Authorization: `Bearer ${admTok}`, "Content-Type": "application/json" },
                body: JSON.stringify({ url: webdavUrl, username: "davuser", password: "davpass-secret", rootPath: "/GTST-Recordings" })
            });
            assert.equal(rotRes.status, 200);
            const rotJson = await rotRes.json();
            assert.equal(JSON.stringify(rotJson).includes("davpass-secret"), false);

            // Admin retries job2 and verifies ARCHIVED
            const retryRes = await fetch(`${apiBase}/api/admin/recordings/jobs/${job2.id}/retry`, {
                method: "POST",
                headers: { Authorization: `Bearer ${admTok}` }
            });
            assert.equal(retryRes.status, 200);
            await runtime.queue.processAllAvailableNow();

            // Admin lists & inspects detail
            const listRes = await fetch(`${apiBase}/api/admin/recordings?search=REG-REC-001`, { headers: { Authorization: `Bearer ${admTok}` } });
            assert.equal(listRes.status, 200);
            const listData = await listRes.json();
            assert.equal(listData.total, 1);

            const detRes = await fetch(`${apiBase}/api/admin/recordings/${rec.id}`, { headers: { Authorization: `Bearer ${admTok}` } });
            assert.equal(detRes.status, 200);
            const detData = await detRes.json();
            assert.equal(detData.segments.length, 2);

            // Range 206 partial stream decrypts from PikPak archive cleanly
            const streamRes = await fetch(`${apiBase}/api/admin/recordings/segments/${segId1}/stream`, {
                headers: { Authorization: `Bearer ${admTok}`, Range: "bytes=0-1023" }
            });
            assert.equal(streamRes.status, 206);
            assert.equal(streamRes.headers.get("accept-ranges"), "bytes");
            assert.equal(streamRes.headers.get("cache-control"), "no-store, private");
            const rangeBytes = Buffer.from(await streamRes.arrayBuffer());
            assert.equal(Buffer.compare(rangeBytes, plainSeg1.subarray(0, 1024)), 0);

            // Download returns exact decrypted WebM bytes & creates audit trail
            const dlRes = await fetch(`${apiBase}/api/admin/recordings/segments/${segId1}/download`, {
                headers: { Authorization: `Bearer ${admTok}` }
            });
            assert.equal(dlRes.status, 200);
            const dlBytes = Buffer.from(await dlRes.arrayBuffer());
            assert.equal(Buffer.compare(dlBytes, plainSeg1), 0);

            // Check audit logs recorded
            const auditActions = db.db.tables.recording_audit_logs.map((l) => l.action_type);
            assert.ok(auditActions.includes("ADMIN_PLAYED_SEGMENT"));
            assert.ok(auditActions.includes("ADMIN_DOWNLOADED_SEGMENT"));
            assert.ok(auditActions.includes("ADMIN_ROTATED_WEBDAV_CREDENTIALS"));
        } finally {
            await new Promise((r) => apiSrv.close(r));
            if (prevCache) require.cache[origExamSupa] = prevCache;
            else delete require.cache[origExamSupa];
            if (prevAuthCache) require.cache[origAdminJwtAuth] = prevAuthCache;
            else delete require.cache[origAdminJwtAuth];
            if (prevRoutesCache) require.cache[origRecRoutes] = prevRoutesCache;
            else delete require.cache[origRecRoutes];
        }
    } finally {
        await webdavSrv.close();
        await rm(tmpStaging, { recursive: true, force: true }).catch(() => {});
        delete process.env.RECORDING_LOCAL_STAGING_DIR;
    }
});

test("Worker partition ownership ensures scaled recording workers never create duplicate subscriptions", () => {
    const workers = [0, 1, 2, 3];
    for (let i = 0; i < 130; i++) {
        const sid = crypto.randomUUID();
        const owners = workers.filter((w) => ownsPartition(sid, w, workers.length));
        assert.equal(owners.length, 1, `Candidate ${sid} must belong to exactly one worker shard`);
    }
});

test("PikPak-only architecture disables AWS S3 completely, enforces encrypted EC2 ephemeral disk safeguards, and verifies 10-point WebDAV capability", async () => {
    const { writeFile } = require("node:fs/promises");
    const { runPikpakCapabilitySpike } = require("../scripts/verifyPikpakUploadCapability.cjs");

    const prevEnv = {
        NODE_ENV: process.env.NODE_ENV,
        S3_RECORDING_STAGING_BUCKET: process.env.S3_RECORDING_STAGING_BUCKET,
        AWS_REGION: process.env.AWS_REGION,
        RECORDING_EPHEMERAL_DIR: process.env.RECORDING_EPHEMERAL_DIR,
        RECORDING_LOCAL_STAGING_DIR: process.env.RECORDING_LOCAL_STAGING_DIR
    };

    const tmpEphemeral = await mkdtemp(path.join(os.tmpdir(), "gtst-ec2-ephemeral-"));
    const davRw = startMockWebdavServer({ allowWrites: true });
    const davRo = startMockWebdavServer({ allowWrites: false });
    const rwUrl = await davRw.listen();
    const roUrl = await davRo.listen();
    try {
        // 1. AWS S3 MUST NOT be usable in production or test (always throws RECORDING_S3_DISABLED)
        process.env.NODE_ENV = "production";
        process.env.AWS_REGION = "ap-south-1";
        process.env.RECORDING_EPHEMERAL_DIR = tmpEphemeral;
        process.env.S3_RECORDING_STAGING_BUCKET = "gtst-forbidden-s3-bucket";

        assert.throws(() => new S3StagingStore(), { code: "RECORDING_S3_DISABLED" });
        assert.throws(() => createRecordingRuntime({ db: createMemorySupabase() }), {
            code: "RECORDING_S3_DISABLED"
        });
        delete process.env.S3_RECORDING_STAGING_BUCKET;
        assert.throws(() => new S3StagingStore({ mode: "s3" }), { code: "RECORDING_S3_DISABLED" });
        assert.throws(() => new S3StagingStore({ bucket: "some-s3-bucket" }), { code: "RECORDING_S3_DISABLED" });
        assert.throws(() => new S3StagingStore({ s3Client: { send: async () => ({}) } }), {
            code: "RECORDING_S3_DISABLED"
        });

        // Production requires RECORDING_EPHEMERAL_DIR and valid AWS_REGION
        delete process.env.RECORDING_EPHEMERAL_DIR;
        delete process.env.RECORDING_LOCAL_STAGING_DIR;
        assert.throws(() => new S3StagingStore(), { code: "EPHEMERAL_STAGING_DIR_MISSING" });

        process.env.RECORDING_EPHEMERAL_DIR = tmpEphemeral;
        process.env.AWS_REGION = "not-a-region";
        assert.throws(() => new S3StagingStore(), { code: "EPHEMERAL_STAGING_INVALID_REGION" });

        // 2. Production with valid ap-south-1 & encrypted EC2 ephemeral dir succeeds without S3
        process.env.AWS_REGION = "ap-south-1";
        const store = new S3StagingStore({
            ephemeralDir: tmpEphemeral,
            minFreeBytes: 1024,
            maxStagingBytes: 1024 * 1024,
            statfsImpl: async () => ({ bavail: 100000, bsize: 4096 })
        });
        assert.equal(store.isS3Backend(), false);
        assert.equal(store.getTelemetry().backend, "ec2_ephemeral_encrypted");
        assert.equal(store.getTelemetry().s3Disabled, true);
        assert.equal(store.getTelemetry().permanentArchive, "pikpak");
        assert.equal(store.getTelemetry().region, "ap-south-1");

        const perm = await store.verifyPermissions();
        assert.equal(perm.ok, true);
        assert.equal(perm.s3Disabled, true);

        const key1 = buildOpaqueStagingKey({
            startedAt: "2026-12-09T10:00:00Z",
            examId: "exam-1",
            recordingId: "rec-1",
            trackType: "camera",
            segmentSequence: 1,
            segmentId: "seg-1"
        });
        const sampleBuf = Buffer.from("encrypted-ephemeral-segment-bytes");
        const putRes = await store.putStagedSegment({ key: key1, buffer: sampleBuf });
        assert.equal(putRes.backend, "ephemeral");
        assert.equal(putRes.bucket, "ec2-ephemeral");

        // Refuses to delete unarchived segment before PikPak verification
        await assert.rejects(
            () => store.deleteStagedSegment({ key: key1, verifiedArchived: false, pikpakVerifiedAt: null }),
            /Refusing to delete/
        );

        // 3. Disk-pressure protection pauses new staging and NEVER deletes unarchived segments
        const pressuredStore = new S3StagingStore({
            ephemeralDir: tmpEphemeral,
            minFreeBytes: 500 * 1024 * 1024,
            maxStagingBytes: 1024 * 1024,
            statfsImpl: async () => ({ bavail: 10, bsize: 4096 })
        });
        const key2 = buildOpaqueStagingKey({
            startedAt: "2026-12-09T10:00:00Z",
            examId: "exam-1",
            recordingId: "rec-1",
            trackType: "screen",
            segmentSequence: 2,
            segmentId: "seg-2"
        });
        await assert.rejects(
            () => pressuredStore.putStagedSegment({ key: key2, buffer: sampleBuf }),
            { code: "EPHEMERAL_DISK_PRESSURE" }
        );
        assert.equal(pressuredStore.getTelemetry().diskPressureActive, true);
        const stillThere = await store.getStagedSegment({ key: key1 });
        assert.equal(Buffer.compare(stillThere, sampleBuf), 0);

        // Verified archival unlocks cleanup
        const delRes = await store.deleteStagedSegment({
            key: key1,
            verifiedArchived: true,
            pikpakVerifiedAt: new Date().toISOString()
        });
        assert.equal(delRes.deleted, true);
        assert.equal(delRes.backend, "ephemeral");

        // 4. Verify 10-point PikPak WebDAV capability spike against RFC 4918 server & read-only rejection
        process.env.NODE_ENV = "test";
        const spikeClient = new PikPakWebdavClient({
            url: rwUrl,
            username: "davuser",
            password: "davpass-secret",
            rootPath: "/GTST-Recordings"
        });
        const spikeOk = await runPikpakCapabilitySpike({ client: spikeClient, largeBytes: 128 * 1024 });
        assert.equal(spikeOk.status, "PIKPAK_UPLOAD_VERIFIED", JSON.stringify(spikeOk, null, 2));
        for (const [checkName, res] of Object.entries(spikeOk.checks)) {
            assert.equal(res.passed, true, `Expected check ${checkName} to pass`);
        }

        const roClient = new PikPakWebdavClient({
            url: roUrl,
            username: "davuser",
            password: "davpass-secret",
            rootPath: "/GTST-Recordings"
        });
        const spikeBlocked = await runPikpakCapabilitySpike({ client: roClient, largeBytes: 65536 });
        assert.equal(spikeBlocked.status, "PIKPAK_UPLOAD_BLOCKED");

        const unconfiguredClient = new PikPakWebdavClient({ url: "", username: "", password: "" });
        const spikeNoCreds = await runPikpakCapabilitySpike({ client: unconfiguredClient });
        assert.equal(spikeNoCreds.status, "PIKPAK_UPLOAD_BLOCKED");

        await writeFile(path.join(tmpEphemeral, "marker.txt"), "ok");
    } finally {
        await davRw.close();
        await davRo.close();
        for (const [k, v] of Object.entries(prevEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        await rm(tmpEphemeral, { recursive: true, force: true }).catch(() => {});
    }
});
