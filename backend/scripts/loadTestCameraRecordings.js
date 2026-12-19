#!/usr/bin/env node
/**
 * Synthetic Load Test for GTST+ Continuous Camera Recording System
 *
 * Tests 10, 25, 50, 100, and 150 simultaneous recording sessions using
 * synthetic WebM payloads (NEVER real student recordings).
 *
 * Safety:
 *   - Runs against an isolated local Express + synthetic storage harness by default
 *     so live production Railway/Supabase environments are NEVER overloaded.
 *   - Refuses to target railway.app or production domains unless explicitly overridden.
 *
 * Usage:
 *   node scripts/loadTestCameraRecordings.js
 *   node scripts/loadTestCameraRecordings.js --levels 10,25,50,100,150 --segments 2 --segment-kb 256
 */

const crypto = require("node:crypto");
const http = require("node:http");
const express = require("express");
const jwt = require("jsonwebtoken");
const { performance } = require("node:perf_hooks");

process.env.NODE_ENV = "test";
process.env.STUDENT_JWT_SECRET = process.env.STUDENT_JWT_SECRET || "loadtest-student-secret-0123456789abcdef";
process.env.ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET || "loadtest-admin-secret-fedcba9876543210";

const { createMemorySupabase } = require("../test/helpers/memorySupabase");

function parseArgs(argv) {
    const out = {
        levels: [10, 25, 50, 100, 150],
        segmentsPerStudent: 2,
        segmentKb: 256, // 256 KB synthetic WebM segment (fast local run; set --segment-kb 2250 for full 300 Kbps 60s size)
        injectFailureRate: 0.05 // 5% transient upload failure rate to verify retry recovery
    };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === "--levels" && argv[i + 1]) {
            out.levels = argv[i + 1].split(",").map((n) => Number(n.trim())).filter((n) => Number.isFinite(n) && n > 0);
            i += 1;
        } else if (arg === "--segments" && argv[i + 1]) {
            out.segmentsPerStudent = Math.max(1, Number(argv[i + 1]) || 2);
            i += 1;
        } else if (arg === "--segment-kb" && argv[i + 1]) {
            out.segmentKb = Math.max(16, Number(argv[i + 1]) || 256);
            i += 1;
        } else if (arg === "--failure-rate" && argv[i + 1]) {
            out.injectFailureRate = Math.min(0.5, Math.max(0, Number(argv[i + 1]) || 0));
            i += 1;
        }
    }
    return out;
}

function percentile(sortedArr, p) {
    if (!sortedArr.length) return 0;
    const idx = Math.min(sortedArr.length - 1, Math.max(0, Math.ceil((p / 100) * sortedArr.length) - 1));
    return Number(sortedArr[idx].toFixed(1));
}

function createSyntheticWebmBuffer(sizeKb) {
    // Valid EBML header signature (1A 45 DF A3) + synthetic video payload
    const header = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]);
    const body = crypto.randomBytes(Math.max(16, sizeKb * 1024 - header.length));
    return Buffer.concat([header, body]);
}

async function runLevel(concurrency, { segmentsPerStudent, segmentKb, injectFailureRate }) {
    const examId = crypto.randomUUID();
    const candidates = [];
    const sessions = [];
    const loginSessions = [];
    const nowIso = new Date().toISOString();

    for (let i = 0; i < concurrency; i += 1) {
        const cid = crypto.randomUUID();
        const aid = crypto.randomUUID();
        const lid = crypto.randomUUID();
        candidates.push({
            id: cid,
            registration_id: `LOAD${String(i + 1).padStart(4, "0")}`,
            hall_ticket_number: `HT${i + 1}`,
            full_name: `Synthetic Student ${i + 1}`,
            student_class: "8"
        });
        sessions.push({
            id: aid,
            candidate_id: cid,
            exam_id: examId,
            status: "IN_PROGRESS",
            started_at: nowIso,
            deadline_at: new Date(Date.now() + 3600_000).toISOString()
        });
        loginSessions.push({
            candidate_id: cid,
            session_id: lid,
            expires_at: new Date(Date.now() + 3600_000).toISOString()
        });
    }

    const db = createMemorySupabase({
        exams: [{ id: examId, exam_code: "LOAD-EXAM", exam_name: "Synthetic Load Exam", status: "ACTIVE" }],
        exam_candidates: candidates,
        exam_sessions: sessions,
        student_login_sessions: loginSessions,
        exam_recordings: [],
        recording_segments: [],
        recording_events: [],
        admin_audit_logs: []
    });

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

    const examSupaPath = require.resolve("../src/config/examSupabase");
    require.cache[examSupaPath] = { id: examSupaPath, filename: examSupaPath, loaded: true, exports: db };
    delete require.cache[require.resolve("../src/utils/studentSessions")];
    delete require.cache[require.resolve("../src/middleware/studentAuth")];
    delete require.cache[require.resolve("../src/routes/invigilationRecording.routes")];

    const { createStudentRecordingRouter } = require("../src/routes/invigilationRecording.routes");

    // Local synthetic storage HTTP receiver simulating direct browser -> Supabase Storage PUTs
    const storedObjects = new Map();
    const storageApp = express();
    storageApp.put(/^\/upload\/([^/]+)\/(.+)$/, express.raw({ type: "*/*", limit: "20mb" }), (req, res) => {
        const key = `${req.params[0]}/${req.params[1]}`;
        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        storedObjects.set(key, { size: buf.length, mimetype: req.headers["content-type"] || "video/webm" });
        res.status(200).json({ Key: key });
    });

    const storageServer = await new Promise((resolve) => {
        const s = http.createServer(storageApp);
        s.listen(0, "127.0.0.1", () => resolve(s));
    });
    const storagePort = storageServer.address().port;

    const mockStorageClient = {
        from(bucket) {
            return {
                async createSignedUploadUrl(storagePath) {
                    return {
                        data: {
                            signedUrl: `http://127.0.0.1:${storagePort}/upload/${bucket}/${storagePath}`,
                            token: "synthetic",
                            path: storagePath
                        },
                        error: null
                    };
                },
                async list(folder, opts = {}) {
                    const search = opts.search || "";
                    const prefix = `${bucket}/${folder ? `${folder}/` : ""}`;
                    const out = [];
                    for (const [key, meta] of storedObjects.entries()) {
                        if (!key.startsWith(prefix)) continue;
                        const name = key.slice(prefix.length);
                        if (name.includes("/")) continue;
                        if (search && !name.includes(search)) continue;
                        out.push({ name, metadata: { size: meta.size, mimetype: meta.mimetype } });
                    }
                    return { data: out, error: null };
                }
            };
        }
    };

    const apiApp = express();
    apiApp.use(express.json({ limit: "100kb" }));
    apiApp.use(
        "/api/invigilation",
        createStudentRecordingRouter({
            db,
            getStorage: () => mockStorageClient,
            getConfig: () => ({
                bucket: "gtst-exam-recordings",
                maxConcurrentSessions: 150,
                maxSegmentBytes: 15 * 1024 * 1024,
                maxSegmentNumber: 180,
                defaultSegmentDurationSeconds: 60,
                signedDownloadTtlSeconds: 120,
                storageQuotaBytes: 100 * 1024 * 1024 * 1024,
                storageHardLimitBytes: 95 * 1024 * 1024 * 1024,
                storageWarnPercent: 80,
                retentionDays: 30,
                activeHeartbeatWindowMs: 5 * 60 * 1000
            })
        })
    );

    const apiServer = await new Promise((resolve) => {
        const s = http.createServer(apiApp);
        s.listen(0, "127.0.0.1", () => resolve(s));
    });
    const apiBase = `http://127.0.0.1:${apiServer.address().port}`;

    const syntheticVideo = createSyntheticWebmBuffer(segmentKb);
    const checksum = crypto.createHash("sha256").update(syntheticVideo).digest("hex");

    const apiLatencies = [];
    let uploadAttempts = 0;
    let uploadSuccesses = 0;
    let injectedRetries = 0;
    let uploadedBytesTotal = 0;
    let completedCount = 0;
    let missingSegmentsTotal = 0;

    const timedApi = async (method, urlPath, token, body) => {
        const t0 = performance.now();
        const res = await fetch(`${apiBase}${urlPath}`, {
            method,
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json"
            },
            body: body !== undefined ? JSON.stringify(body) : undefined
        });
        const json = await res.json().catch(() => ({}));
        apiLatencies.push(performance.now() - t0);
        return { status: res.status, body: json };
    };

    const cpuStart = process.cpuUsage();
    const wallStart = performance.now();

    await Promise.all(
        candidates.map(async (cand, idx) => {
            const attempt = sessions[idx];
            const loginSess = loginSessions[idx];
            const token = jwt.sign(
                {
                    candidateId: cand.id,
                    registrationId: cand.registration_id,
                    studentClass: cand.student_class,
                    loginSessionId: loginSess.session_id,
                    typ: "student"
                },
                process.env.STUDENT_JWT_SECRET,
                { expiresIn: "1h" }
            );

            const startRes = await timedApi("POST", "/api/invigilation/sessions/start", token, {
                attemptId: attempt.id,
                mimeType: "video/webm;codecs=vp8",
                segmentDurationSeconds: 60,
                consentAcknowledged: true
            });
            if (startRes.status !== 201 && startRes.status !== 200) return;
            const recId = startRes.body.recordingSessionId;

            for (let seg = 1; seg <= segmentsPerStudent; seg += 1) {
                const urlRes = await timedApi("POST", `/api/invigilation/sessions/${recId}/upload-url`, token, {
                    segmentNumber: seg,
                    fileSizeBytes: syntheticVideo.length,
                    mimeType: "video/webm;codecs=vp8"
                });
                if (urlRes.status !== 200 || !urlRes.body.uploadUrl) continue;

                // Simulate direct browser -> Supabase Storage PUT with transient retry injection
                let uploaded = false;
                for (let attemptNo = 1; attemptNo <= 3 && !uploaded; attemptNo += 1) {
                    uploadAttempts += 1;
                    if (attemptNo === 1 && Math.random() < injectFailureRate) {
                        injectedRetries += 1;
                        await new Promise((r) => setTimeout(r, 15));
                        continue;
                    }
                    const putRes = await fetch(urlRes.body.uploadUrl, {
                        method: "PUT",
                        headers: { "Content-Type": "video/webm", "x-upsert": "true" },
                        body: syntheticVideo
                    });
                    if (putRes.ok) {
                        uploaded = true;
                        uploadSuccesses += 1;
                        uploadedBytesTotal += syntheticVideo.length;
                    }
                }

                if (uploaded) {
                    await timedApi("POST", `/api/invigilation/sessions/${recId}/confirm-segment`, token, {
                        segmentNumber: seg,
                        fileSizeBytes: syntheticVideo.length,
                        mimeType: "video/webm;codecs=vp8",
                        checksum,
                        durationSeconds: 60
                    });
                }
            }

            await timedApi("POST", `/api/invigilation/sessions/${recId}/heartbeat`, token, {
                status: "recording",
                cameraActive: true,
                pendingLocalSegments: 0
            });

            const finRes = await timedApi("POST", `/api/invigilation/sessions/${recId}/finalize`, token, {
                totalSegmentsExpected: segmentsPerStudent,
                reason: "exam_submitted"
            });

            if (finRes.status === 200 && finRes.body.status === "completed") {
                completedCount += 1;
            }
            if (Array.isArray(finRes.body?.missingSegments)) {
                missingSegmentsTotal += finRes.body.missingSegments.length;
            }
        })
    );

    const wallMs = performance.now() - wallStart;
    const cpuDelta = process.cpuUsage(cpuStart);
    const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
    const cpuMs = Number(((cpuDelta.user + cpuDelta.system) / 1000).toFixed(1));

    await new Promise((r) => apiServer.close(() => r()));
    await new Promise((r) => storageServer.close(() => r()));

    apiLatencies.sort((a, b) => a - b);
    const totalExpectedUploads = concurrency * segmentsPerStudent;
    const throughputMbPerSec = Number(((uploadedBytesTotal / (1024 * 1024)) / Math.max(0.001, wallMs / 1000)).toFixed(2));

    return {
        concurrency,
        wallMs: Math.round(wallMs),
        apiP50Ms: percentile(apiLatencies, 50),
        apiP95Ms: percentile(apiLatencies, 95),
        apiP99Ms: percentile(apiLatencies, 99),
        uploadSuccessRatePct: Number(((uploadSuccesses / Math.max(1, totalExpectedUploads)) * 100).toFixed(2)),
        injectedRetries,
        throughputMbPerSec,
        missingSegments: missingSegmentsTotal,
        completionRatePct: Number(((completedCount / concurrency) * 100).toFixed(2)),
        cpuMs,
        rssMb
    };
}

(async () => {
    const opts = parseArgs(process.argv.slice(2));
    console.log("GTST+ Continuous Camera Recording Synthetic Load Test");
    console.log(`Mode: Isolated local harness (synthetic WebM ${opts.segmentKb} KB x ${opts.segmentsPerStudent} segments/student, ${(opts.injectFailureRate * 100).toFixed(0)}% transient retry injection)`);
    console.log("Note: Measures Node/Express API + direct upload orchestration locally; production Supabase Storage egress/concurrency must still be validated in staging before exam day.\n");

    const results = [];
    for (const level of opts.levels) {
        const r = await runLevel(level, opts);
        results.push(r);
        console.log(
            `[Sessions=${String(r.concurrency).padStart(3)}] wall=${r.wallMs}ms | API p50=${r.apiP50Ms}ms p95=${r.apiP95Ms}ms p99=${r.apiP99Ms}ms | uploadOK=${r.uploadSuccessRatePct}% (retries=${r.injectedRetries}) | ${r.throughputMbPerSec} MB/s | missing=${r.missingSegments} | completed=${r.completionRatePct}% | cpu=${r.cpuMs}ms rss=${r.rssMb}MB`
        );
    }

    console.log("\nJSON_SUMMARY=" + JSON.stringify(results));
})().catch((err) => {
    console.error("Load test failed:", err);
    process.exit(1);
});
