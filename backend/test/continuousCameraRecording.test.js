const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const express = require("express");
const jwt = require("jsonwebtoken");

process.env.NODE_ENV = "test";
process.env.STUDENT_JWT_SECRET = process.env.STUDENT_JWT_SECRET || "test-student-jwt-secret-0123456789abcdef";
process.env.ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET || "test-admin-jwt-secret-fedcba9876543210";

const { createMemorySupabase } = require("./helpers/memorySupabase");

function createMockPrivateStorage() {
    const objects = new Map(); // `${bucket}/${path}` -> { size, mimetype, buffer }

    return {
        objects,
        putObject(bucket, storagePath, buffer, mimetype = "video/webm") {
            objects.set(`${bucket}/${storagePath}`, {
                size: buffer.length,
                mimetype,
                buffer
            });
        },
        from(bucket) {
            return {
                async createSignedUploadUrl(storagePath) {
                    const token = crypto.randomBytes(12).toString("hex");
                    return {
                        data: {
                            signedUrl: `https://mock-storage.local/upload/${bucket}/${encodeURIComponent(storagePath)}?token=${token}`,
                            token,
                            path: storagePath
                        },
                        error: null
                    };
                },
                async list(folder, opts = {}) {
                    const search = opts.search || "";
                    const prefix = `${bucket}/${folder ? `${folder}/` : ""}`;
                    const out = [];
                    for (const [key, meta] of objects.entries()) {
                        if (!key.startsWith(prefix)) continue;
                        const name = key.slice(prefix.length);
                        if (name.includes("/")) continue;
                        if (search && !name.includes(search)) continue;
                        out.push({
                            name,
                            metadata: { size: meta.size, mimetype: meta.mimetype }
                        });
                    }
                    return { data: out, error: null };
                },
                async createSignedUrl(storagePath, expiresInSeconds, options = {}) {
                    const dl = options?.download ? `&download=${encodeURIComponent(options.download)}` : "";
                    return {
                        data: {
                            signedUrl: `https://mock-storage.local/signed/${bucket}/${encodeURIComponent(storagePath)}?exp=${expiresInSeconds}${dl}`
                        },
                        error: null
                    };
                }
            };
        }
    };
}

function buildTestHarness({ maxConcurrentSessions = 150, storageHardLimitBytes = 95 * 1024 * 1024 * 1024 } = {}) {
    const examId = crypto.randomUUID();
    const studentAId = crypto.randomUUID();
    const studentBId = crypto.randomUUID();
    const attemptAId = crypto.randomUUID();
    const attemptBId = crypto.randomUUID();
    const adminId = crypto.randomUUID();
    const loginSessionA = crypto.randomUUID();
    const loginSessionB = crypto.randomUUID();

    const nowIso = new Date().toISOString();
    const db = createMemorySupabase({
        admin_users: [
            { id: adminId, name: "Chief Invigilator", email: "admin@gtst.test", role: "admin", is_active: true }
        ],
        exams: [
            { id: examId, exam_code: "GTST-2026-TEST", exam_name: "GTST+ Test Exam", status: "ACTIVE" }
        ],
        exam_candidates: [
            { id: studentAId, registration_id: "GTST260001", hall_ticket_number: "HT001", full_name: "Student Alpha", student_class: "8" },
            { id: studentBId, registration_id: "GTST260002", hall_ticket_number: "HT002", full_name: "Student Beta", student_class: "8" }
        ],
        exam_sessions: [
            { id: attemptAId, candidate_id: studentAId, exam_id: examId, status: "IN_PROGRESS", started_at: nowIso, deadline_at: new Date(Date.now() + 3600_000).toISOString() },
            { id: attemptBId, candidate_id: studentBId, exam_id: examId, status: "IN_PROGRESS", started_at: nowIso, deadline_at: new Date(Date.now() + 3600_000).toISOString() }
        ],
        student_login_sessions: [
            { candidate_id: studentAId, session_id: loginSessionA, expires_at: new Date(Date.now() + 3600_000).toISOString() },
            { candidate_id: studentBId, session_id: loginSessionB, expires_at: new Date(Date.now() + 3600_000).toISOString() }
        ],
        exam_recordings: [],
        recording_segments: [],
        recording_events: [],
        admin_audit_logs: []
    });

    // Inject mock DB into examSupabase cache before loading auth middleware
    const examSupaPath = require.resolve("../src/config/examSupabase");
    require.cache[examSupaPath] = { id: examSupaPath, filename: examSupaPath, loaded: true, exports: db };

    // Stub touch_student_login_session RPC on memory db
    const origRpc = db.rpc.bind(db);
    db.rpc = async (name, args) => {
        if (name === "touch_student_login_session") {
            return {
                data: { active: true, expiresAt: new Date(Date.now() + 3600_000).toISOString(), serverTime: new Date().toISOString() },
                error: null
            };
        }
        return origRpc(name, args);
    };

    delete require.cache[require.resolve("../src/utils/studentSessions")];
    delete require.cache[require.resolve("../src/middleware/studentAuth")];
    delete require.cache[require.resolve("../src/middleware/adminJwtAuth")];
    delete require.cache[require.resolve("../src/routes/invigilationRecording.routes")];

    const { createStudentRecordingRouter, createAdminCameraRecordingRouter } = require("../src/routes/invigilationRecording.routes");
    const mockStorage = createMockPrivateStorage();

    const cfg = {
        bucket: "gtst-exam-recordings",
        maxConcurrentSessions,
        maxSegmentBytes: 15 * 1024 * 1024,
        maxSegmentNumber: 180,
        defaultSegmentDurationSeconds: 60,
        signedDownloadTtlSeconds: 120,
        storageQuotaBytes: 100 * 1024 * 1024 * 1024,
        storageHardLimitBytes,
        storageWarnPercent: 80,
        retentionDays: 30,
        activeHeartbeatWindowMs: 5 * 60 * 1000
    };

    const auditEntries = [];
    const deps = {
        db,
        getStorage: () => mockStorage,
        getConfig: () => cfg,
        logAdminAction: async (admId, action, resourceType, resourceId, metadata) => {
            auditEntries.push({ admId, action, resourceType, resourceId, metadata });
            await db.from("admin_audit_logs").insert({
                admin_id: admId,
                action,
                resource_type: resourceType,
                resource_id: String(resourceId),
                metadata
            });
        }
    };

    const app = express();
    app.use(express.json({ limit: "100kb" }));
    app.use("/api/invigilation", createStudentRecordingRouter(deps));
    app.use("/api/admin/camera-recordings", createAdminCameraRecordingRouter(deps));

    const tokenA = jwt.sign(
        { candidateId: studentAId, registrationId: "GTST260001", studentClass: "8", loginSessionId: loginSessionA, typ: "student" },
        process.env.STUDENT_JWT_SECRET,
        { expiresIn: "1h" }
    );
    const tokenB = jwt.sign(
        { candidateId: studentBId, registrationId: "GTST260002", studentClass: "8", loginSessionId: loginSessionB, typ: "student" },
        process.env.STUDENT_JWT_SECRET,
        { expiresIn: "1h" }
    );
    const adminToken = jwt.sign(
        { adminId, role: "admin", typ: "admin" },
        process.env.ADMIN_JWT_SECRET,
        { expiresIn: "1h" }
    );

    const server = http.createServer(app);
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const { port } = server.address();
            const baseUrl = `http://127.0.0.1:${port}`;
            const reqJson = async (method, urlPath, token, body) => {
                const headers = {};
                if (token) headers.Authorization = `Bearer ${token}`;
                if (body !== undefined) headers["Content-Type"] = "application/json";
                const res = await fetch(`${baseUrl}${urlPath}`, {
                    method,
                    headers,
                    body: body !== undefined ? JSON.stringify(body) : undefined
                });
                const json = await res.json().catch(() => ({}));
                return { status: res.status, body: json };
            };
            resolve({
                server,
                db,
                mockStorage,
                auditEntries,
                ids: { examId, studentAId, studentBId, attemptAId, attemptBId, adminId },
                tokens: { tokenA, tokenB, adminToken },
                reqJson,
                close: () => new Promise((r) => server.close(() => r()))
            });
        });
    });
}

test("Full camera-only segmented recording lifecycle, idempotency, verification, and admin audit trail", async () => {
    const h = await buildTestHarness();
    try {
        // 1. Start recording session for Student A
        const start1 = await h.reqJson("POST", "/api/invigilation/sessions/start", h.tokens.tokenA, {
            attemptId: h.ids.attemptAId,
            mimeType: "video/webm;codecs=vp8",
            segmentDurationSeconds: 60,
            consentAcknowledged: true
        });
        assert.equal(start1.status, 201);
        assert.equal(start1.body.success, true);
        assert.equal(start1.body.config.audioEnabled, false);
        const recSessionId = start1.body.recordingSessionId;
        assert.ok(recSessionId);

        // 2. Idempotent resume returns the exact same session
        const start2 = await h.reqJson("POST", "/api/invigilation/sessions/start", h.tokens.tokenA, {
            attemptId: h.ids.attemptAId,
            mimeType: "video/webm;codecs=vp8"
        });
        assert.equal(start2.status, 200);
        assert.equal(start2.body.resumed, true);
        assert.equal(start2.body.recordingSessionId, recSessionId);

        // 3. Request signed upload URL for segment 1 (direct to private Supabase Storage)
        const syntheticWebm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(120_000, 0x2a)]);
        const sha256 = crypto.createHash("sha256").update(syntheticWebm).digest("hex");

        const urlRes = await h.reqJson("POST", `/api/invigilation/sessions/${recSessionId}/upload-url`, h.tokens.tokenA, {
            segmentNumber: 1,
            fileSizeBytes: syntheticWebm.length,
            mimeType: "video/webm;codecs=vp8"
        });
        assert.equal(urlRes.status, 200);
        assert.equal(urlRes.body.alreadyUploaded, false);
        assert.equal(urlRes.body.bucket, "gtst-exam-recordings");
        assert.match(urlRes.body.uploadUrl, /mock-storage\.local\/upload\/gtst-exam-recordings/);

        // Confirming BEFORE file is uploaded to storage must fail with 422
        const badConfirm = await h.reqJson("POST", `/api/invigilation/sessions/${recSessionId}/confirm-segment`, h.tokens.tokenA, {
            segmentNumber: 1,
            fileSizeBytes: syntheticWebm.length,
            mimeType: "video/webm;codecs=vp8",
            checksum: sha256
        });
        assert.equal(badConfirm.status, 422);
        assert.equal(badConfirm.body.code, "STORAGE_VERIFICATION_FAILED");

        // Simulate browser direct PUT into private Supabase Storage at canonical path
        const canonicalPath = `${h.ids.examId}/${h.ids.studentAId}/${h.ids.attemptAId}/${recSessionId}/segment_0001.webm`;
        h.mockStorage.putObject("gtst-exam-recordings", canonicalPath, syntheticWebm, "video/webm");

        // Confirm after upload succeeds and verifies storage object
        const confirmRes = await h.reqJson("POST", `/api/invigilation/sessions/${recSessionId}/confirm-segment`, h.tokens.tokenA, {
            segmentNumber: 1,
            fileSizeBytes: syntheticWebm.length,
            mimeType: "video/webm;codecs=vp8",
            checksum: sha256,
            durationSeconds: 60
        });
        assert.equal(confirmRes.status, 200);
        assert.equal(confirmRes.body.uploadedSegments, 1);
        assert.deepEqual(confirmRes.body.missingSegments, []);

        // Duplicate upload-url for already verified segment returns alreadyUploaded: true
        const dupUrlRes = await h.reqJson("POST", `/api/invigilation/sessions/${recSessionId}/upload-url`, h.tokens.tokenA, {
            segmentNumber: 1,
            fileSizeBytes: syntheticWebm.length,
            mimeType: "video/webm;codecs=vp8"
        });
        assert.equal(dupUrlRes.status, 200);
        assert.equal(dupUrlRes.body.alreadyUploaded, true);

        // Heartbeat & event logging with server timestamps
        const hb = await h.reqJson("POST", `/api/invigilation/sessions/${recSessionId}/heartbeat`, h.tokens.tokenA, {
            status: "recording",
            cameraActive: true,
            pendingLocalSegments: 0
        });
        assert.equal(hb.status, 200);
        assert.ok(hb.body.serverTime);

        const ev = await h.reqJson("POST", `/api/invigilation/sessions/${recSessionId}/events`, h.tokens.tokenA, {
            eventType: "TAB_HIDDEN",
            eventMetadata: { visibilityState: "hidden" }
        });
        assert.equal(ev.status, 201);
        assert.ok(ev.body.event.event_timestamp);

        // Finalize with all expected segments uploaded -> completed
        const fin = await h.reqJson("POST", `/api/invigilation/sessions/${recSessionId}/finalize`, h.tokens.tokenA, {
            totalSegmentsExpected: 1,
            reason: "exam_submitted"
        });
        assert.equal(fin.status, 200);
        assert.equal(fin.body.status, "completed");
        assert.deepEqual(fin.body.missingSegments, []);

        // Admin dashboard summary, list, detail, and short-lived signed URL (with audit logging)
        const adminSum = await h.reqJson("GET", "/api/admin/camera-recordings/summary", h.tokens.adminToken);
        assert.equal(adminSum.status, 200);
        assert.equal(adminSum.body.summary.totalRegisteredStudents, 2);
        assert.equal(adminSum.body.summary.completedRecordings, 1);
        assert.equal(adminSum.body.summary.totalStorageBytes, syntheticWebm.length);

        const adminDetail = await h.reqJson("GET", `/api/admin/camera-recordings/${recSessionId}`, h.tokens.adminToken);
        assert.equal(adminDetail.status, 200);
        assert.equal(adminDetail.body.segments.length, 1);
        assert.equal(adminDetail.body.missingSegments.length, 0);

        const segId = adminDetail.body.segments[0].id;
        const signedPlay = await h.reqJson(
            "GET",
            `/api/admin/camera-recordings/${recSessionId}/segments/${segId}/signed-url?download=1`,
            h.tokens.adminToken
        );
        assert.equal(signedPlay.status, 200);
        assert.match(signedPlay.body.signedUrl, /mock-storage\.local\/signed\/gtst-exam-recordings/);
        assert.equal(signedPlay.body.expiresInSeconds, 120);

        assert.ok(h.auditEntries.some((a) => a.action === "CAMERA_RECORDING_VIEWED"));
        assert.ok(h.auditEntries.some((a) => a.action === "CAMERA_RECORDING_SEGMENT_DOWNLOADED"));
    } finally {
        await h.close();
    }
});

test("Security & integrity: IDOR prevention, missing segment detection, path injection rejection, and concurrency cap", async () => {
    const h = await buildTestHarness({ maxConcurrentSessions: 1 });
    try {
        // Student A starts session (takes slot 1 of 1)
        const startA = await h.reqJson("POST", "/api/invigilation/sessions/start", h.tokens.tokenA, {
            attemptId: h.ids.attemptAId,
            mimeType: "video/webm"
        });
        assert.equal(startA.status, 201);
        const recSessionA = startA.body.recordingSessionId;

        // Concurrency cap: Student B rejected with 429 when maxConcurrentSessions (1) is full
        const startB = await h.reqJson("POST", "/api/invigilation/sessions/start", h.tokens.tokenB, {
            attemptId: h.ids.attemptBId,
            mimeType: "video/webm"
        });
        assert.equal(startB.status, 429);
        assert.equal(startB.body.code, "MAX_CONCURRENT_RECORDINGS_REACHED");

        // IDOR checks: Student B cannot access Student A's attempt or recording session
        const idorStart = await h.reqJson("POST", "/api/invigilation/sessions/start", h.tokens.tokenB, {
            attemptId: h.ids.attemptAId,
            mimeType: "video/webm"
        });
        assert.equal(idorStart.status, 403);

        const idorUrl = await h.reqJson("POST", `/api/invigilation/sessions/${recSessionA}/upload-url`, h.tokens.tokenB, {
            segmentNumber: 1,
            fileSizeBytes: 5000,
            mimeType: "video/webm"
        });
        assert.equal(idorUrl.status, 403);

        const idorFinalize = await h.reqJson("POST", `/api/invigilation/sessions/${recSessionA}/finalize`, h.tokens.tokenB, {
            totalSegmentsExpected: 1
        });
        assert.equal(idorFinalize.status, 403);

        // Cross-role isolation: Student A cannot access Admin recording APIs
        const crossRole = await h.reqJson("GET", "/api/admin/camera-recordings/summary", h.tokens.tokenA);
        assert.equal(crossRole.status, 401);

        // Reject client-supplied storagePath, audio-only MIME, and oversized segment
        const pathInjection = await h.reqJson("POST", `/api/invigilation/sessions/${recSessionA}/upload-url`, h.tokens.tokenA, {
            segmentNumber: 1,
            fileSizeBytes: 1024,
            mimeType: "video/webm",
            storagePath: "../../other-student/segment_0001.webm"
        });
        assert.equal(pathInjection.status, 400);
        assert.equal(pathInjection.body.code, "CLIENT_STORAGE_PATH_FORBIDDEN");

        const badMime = await h.reqJson("POST", `/api/invigilation/sessions/${recSessionA}/upload-url`, h.tokens.tokenA, {
            segmentNumber: 1,
            fileSizeBytes: 1024,
            mimeType: "audio/webm"
        });
        assert.equal(badMime.status, 400);

        const oversized = await h.reqJson("POST", `/api/invigilation/sessions/${recSessionA}/upload-url`, h.tokens.tokenA, {
            segmentNumber: 1,
            fileSizeBytes: 25 * 1024 * 1024,
            mimeType: "video/webm"
        });
        assert.equal(oversized.status, 400);

        // Missing segment detection: upload segments 1 and 3 only (segment 2 missing!)
        const segBuf = Buffer.alloc(64_000, 0x11);
        for (const num of [1, 3]) {
            const u = await h.reqJson("POST", `/api/invigilation/sessions/${recSessionA}/upload-url`, h.tokens.tokenA, {
                segmentNumber: num,
                fileSizeBytes: segBuf.length,
                mimeType: "video/webm"
            });
            assert.equal(u.status, 200);
            const p = `${h.ids.examId}/${h.ids.studentAId}/${h.ids.attemptAId}/${recSessionA}/segment_${String(num).padStart(4, "0")}.webm`;
            h.mockStorage.putObject("gtst-exam-recordings", p, segBuf, "video/webm");
            const c = await h.reqJson("POST", `/api/invigilation/sessions/${recSessionA}/confirm-segment`, h.tokens.tokenA, {
                segmentNumber: num,
                fileSizeBytes: segBuf.length,
                mimeType: "video/webm"
            });
            assert.equal(c.status, 200);
        }

        const finIncomplete = await h.reqJson("POST", `/api/invigilation/sessions/${recSessionA}/finalize`, h.tokens.tokenA, {
            totalSegmentsExpected: 3
        });
        assert.equal(finIncomplete.status, 200);
        assert.equal(finIncomplete.body.status, "incomplete");
        assert.deepEqual(finIncomplete.body.missingSegments, [2]);
    } finally {
        await h.close();
    }
});
