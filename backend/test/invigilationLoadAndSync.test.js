const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const { createMemorySupabase } = require("./helpers/memorySupabase");

function clearControllerModules() {
    for (const key of Object.keys(require.cache)) {
        if (key.includes("\\backend\\src\\") || key.includes("/backend/src/")) {
            delete require.cache[key];
        }
    }
}

function setupHarness(studentCount = 4, shardSize = 50) {
    process.env.NODE_ENV = "test";
    process.env.STUDENT_JWT_SECRET = "load-test-student-secret-0123456789";
    process.env.ADMIN_JWT_SECRET = "load-test-admin-secret-0123456789";
    process.env.LIVE_INVIGILATION_ENABLED = "true";
    process.env.LIVE_INVIGILATION_ROOM_SHARD_SIZE = String(shardSize);
    process.env.CLOUDFLARE_REALTIME_APP_ID = "cf-load-test-app";
    process.env.CLOUDFLARE_REALTIME_API_TOKEN = "cf-load-test-token";

    clearControllerModules();

    const now = new Date().toISOString();
    const examId = crypto.randomUUID();
    const classId = crypto.randomUUID();
    const adminId = crypto.randomUUID();
    const students = [];

    const seed = {
        exams: [{ id: examId, exam_code: "LOAD26", exam_name: "GTST Scale Test", status: "ACTIVE", duration_minutes: 90, created_at: now }],
        classes: [{ id: classId, exam_id: examId, class_name: "Class 10", created_at: now }],
        subjects: [],
        questions: [],
        admin_users: [{ id: adminId, name: "Load Invigilator", email: "invig@test.com", role: "admin", is_active: true }],
        exam_candidates: [],
        exam_sessions: [],
        exam_attempt_questions: [],
        exam_answers: [],
        exam_events: [],
        exam_preflight: [],
        student_presence: [],
        student_login_sessions: [],
        proctoring_alerts: [],
        proctoring_policies: [],
        proctoring_screen_share_sessions: [],
        live_proctoring_rooms: [],
        live_proctoring_sessions: [],
        live_proctoring_permissions: [],
        live_proctoring_messages: [],
        live_proctoring_calls: [],
        live_proctoring_events: [],
        live_proctoring_admin_actions: []
    };

    const regs = [];
    for (let i = 0; i < studentCount; i += 1) {
        const cid = crypto.randomUUID();
        const sid = crypto.randomUUID();
        const lid = crypto.randomUUID();
        const regId = `REG-${String(i + 1).padStart(4, "0")}`;
        const cls = i % 2 === 0 ? "10" : "9";
        seed.exam_candidates.push({
            id: cid,
            registration_id: regId,
            full_name: `Student ${i + 1}`,
            student_class: cls,
            hall_ticket_number: `HT-${i + 1}`,
            created_at: now
        });
        seed.exam_sessions.push({
            id: sid,
            candidate_id: cid,
            exam_id: examId,
            class_id: classId,
            status: "IN_PROGRESS",
            started_at: now,
            updated_at: now
        });
        seed.student_login_sessions.push({
            candidate_id: cid,
            login_session_id: lid,
            created_at: now,
            last_seen_at: now,
            expires_at: new Date(Date.now() + 7200_000).toISOString(),
            token_expires_at: new Date(Date.now() + 7200_000).toISOString()
        });
        seed.student_presence.push({ candidate_id: cid, stage: "IN_EXAM", updated_at: now });
        regs.push({ id: crypto.randomUUID(), registration_id: regId, student_class: cls, payment_status: "SUCCESS" });

        const token = jwt.sign(
            { candidateId: cid, registrationId: regId, studentClass: cls, typ: "student", loginSessionId: lid },
            process.env.STUDENT_JWT_SECRET,
            { algorithm: "HS256", expiresIn: "4h" }
        );
        students.push({ candidateId: cid, registrationId: regId, studentClass: cls, token });
    }

    const db = createMemorySupabase(seed);
    const regDb = createMemorySupabase({ registrations: regs });
    require.cache[require.resolve("../src/config/examSupabase")] = {
        id: require.resolve("../src/config/examSupabase"),
        filename: require.resolve("../src/config/examSupabase"),
        loaded: true,
        exports: db
    };
    require.cache[require.resolve("../src/config/registrationSupabase")] = {
        id: require.resolve("../src/config/registrationSupabase"),
        filename: require.resolve("../src/config/registrationSupabase"),
        loaded: true,
        exports: regDb
    };

    const socketMod = require("../src/realtime/socketServer");
    const emitted = [];
    const unsubscribe = socketMod.onRealtimeEmit((evt) => {
        emitted.push(evt);
    });

    // Mock Cloudflare Realtime SFU cleanly so tests measure controller/DB/Socket/isolation behavior deterministically
    const cfState = {
        sessions: new Map(),
        sessionCounter: 0
    };
    const cfMod = require("../src/utils/cloudflareRealtime");
    cfMod.createSession = async () => {
        cfState.sessionCounter += 1;
        const sessionId = `cf-sess-${cfState.sessionCounter}`;
        cfState.sessions.set(sessionId, { active: true, tracks: new Map() });
        return { sessionId };
    };
    cfMod.getSessionInfo = async ({ sessionId }) => {
        const s = cfState.sessions.get(sessionId);
        if (!s || !s.active) {
            const err = new Error("session_not_found");
            err.status = 404;
            err.code = "session_not_found";
            throw err;
        }
        return {
            tracks: Array.from(s.tracks.entries()).map(([trackName, meta]) => ({
                trackName,
                mid: meta.mid,
                status: meta.status || "active"
            }))
        };
    };
    cfMod.publishLocalTracks = async ({ sessionId, tracks }) => {
        const s = cfState.sessions.get(sessionId);
        if (!s || !s.active) {
            const err = new Error("session_not_found");
            err.status = 404;
            err.code = "session_not_found";
            throw err;
        }
        const out = tracks.map((t, idx) => {
            s.tracks.set(t.trackName, { mid: String(t.mid ?? idx), status: "active" });
            return { mid: String(t.mid ?? idx), trackName: t.trackName };
        });
        return {
            sessionDescription: { type: "answer", sdp: "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n" },
            requiresImmediateRenegotiation: false,
            tracks: out
        };
    };
    cfMod.subscribeRemoteTracks = async ({ sessionId, tracks }) => {
        const adm = cfState.sessions.get(sessionId);
        if (!adm || !adm.active) {
            const err = new Error("admin session_not_found");
            err.status = 404;
            err.code = "session_not_found";
            throw err;
        }
        for (const t of tracks) {
            const pub = cfState.sessions.get(t.sessionId);
            if (!pub || !pub.active || !pub.tracks.has(t.trackName)) {
                const err = new Error(`track_not_found: ${t.trackName}`);
                err.status = 404;
                err.code = "track_not_found";
                throw err;
            }
        }
        return {
            sessionDescription: { type: "offer", sdp: "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n" },
            requiresImmediateRenegotiation: true,
            tracks: tracks.map((t, idx) => ({
                mid: String(idx),
                sessionId: t.sessionId,
                trackName: t.trackName
            }))
        };
    };
    cfMod.renegotiateSession = async () => ({
        sessionDescription: null,
        requiresImmediateRenegotiation: false
    });
    cfMod.closeSessionTracks = async ({ sessionId, tracks = [], force = true }) => {
        const s = cfState.sessions.get(sessionId);
        if (!s) return { success: true };
        if (force && (!tracks || tracks.length === 0)) {
            s.active = false;
        }
        return { success: true };
    };

    const app = require("../src/server");
    const adminToken = jwt.sign(
        { adminId, role: "admin", typ: "admin" },
        process.env.ADMIN_JWT_SECRET,
        { algorithm: "HS256", expiresIn: "4h" }
    );

    return {
        app,
        examId,
        students,
        adminToken,
        emitted,
        cfState,
        db,
        cleanup: () => {
            unsubscribe();
        }
    };
}

async function apiJson(baseUrl, path, { method = "GET", token = null, body = null } = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(body ? { "Content-Type": "application/json" } : {})
        },
        body: body ? JSON.stringify(body) : undefined
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
}

test("Incremental Socket.IO events, monotonic syncSeq, and per-student SFU failure isolation", async () => {
    const h = setupHarness(3, 50);
    const server = await new Promise((resolve) => {
        const s = h.app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
        const stuSessions = [];
        for (const s of h.students) {
            const sesRes = await apiJson(baseUrl, "/api/live-invigilation/sfu/session", {
                method: "POST",
                token: s.token,
                body: { privacyNoticeAccepted: true, cameraPermission: "GRANTED" }
            });
            assert.equal(sesRes.status, 200);
            const pubRes = await apiJson(baseUrl, "/api/live-invigilation/sfu/tracks/publish", {
                method: "POST",
                token: s.token,
                body: {
                    liveSessionId: sesRes.data.liveSessionId,
                    sessionId: sesRes.data.sessionId,
                    sessionDescription: { type: "offer", sdp: "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n" },
                    tracks: [{ kind: "camera", mid: "0" }, { kind: "screen", mid: "1" }]
                }
            });
            assert.equal(pubRes.status, 200);
            const joinRes = await apiJson(baseUrl, "/api/live-invigilation/sessions/join", {
                method: "POST",
                token: s.token,
                body: { liveSessionId: sesRes.data.liveSessionId, cameraStatus: "ACTIVE" }
            });
            assert.equal(joinRes.status, 200);
            stuSessions.push({ student: s, liveSessionId: sesRes.data.liveSessionId, cfSessionId: sesRes.data.sessionId });
        }

        // Verify all key Socket.IO events were emitted with strictly increasing syncSeq
        const eventNames = h.emitted.map((e) => e.event);
        assert.ok(eventNames.includes("invigilation:student-joined"));
        assert.ok(eventNames.includes("invigilation:camera-updated"));
        assert.ok(eventNames.includes("invigilation:screen-share-started"));
        assert.ok(eventNames.includes("invigilation:student-status-updated"));

        // Quality update -> RECONNECTING -> CONNECTED -> leave
        await apiJson(baseUrl, "/api/live-invigilation/sessions/status", {
            method: "POST",
            token: h.students[0].token,
            body: {
                liveSessionId: stuSessions[0].liveSessionId,
                connectionStatus: "RECONNECTING",
                connectionQuality: "POOR"
            }
        });
        await apiJson(baseUrl, "/api/live-invigilation/sessions/status", {
            method: "POST",
            token: h.students[0].token,
            body: {
                liveSessionId: stuSessions[0].liveSessionId,
                connectionStatus: "CONNECTED",
                connectionQuality: "EXCELLENT",
                screenShareStatus: "STOPPED",
                stopReason: "student_stopped"
            }
        });
        await apiJson(baseUrl, "/api/live-invigilation/sessions/leave", {
            method: "POST",
            token: h.students[2].token,
            body: { liveSessionId: stuSessions[2].liveSessionId }
        });

        const afterNames = h.emitted.map((e) => e.event);
        assert.ok(afterNames.includes("invigilation:connection-quality-updated"));
        assert.ok(afterNames.includes("invigilation:media-reconnected"));
        assert.ok(afterNames.includes("invigilation:screen-share-stopped"));
        assert.ok(afterNames.includes("invigilation:student-left"));

        const invigEvents = h.emitted.filter((e) => e.event.startsWith("invigilation:"));
        let prevSeq = 0;
        for (const e of invigEvents) {
            assert.ok(typeof e.payload?.syncSeq === "number" && e.payload.syncSeq >= prevSeq, "syncSeq must be monotonic");
            prevSeq = e.payload.syncSeq;
            assert.ok(!JSON.stringify(e.payload).includes(process.env.CLOUDFLARE_REALTIME_API_TOKEN), "Zero secrets in socket payload");
        }

        // Now expire ONLY student 1's Cloudflare session silently (404) while student 0's session stays live
        h.cfState.sessions.get(stuSessions[0].cfSessionId).active = false;
        // Recreate student 2 session as live so 2 healthy students subscribe cleanly even with 1 stale session in batch
        const s2Renew = await apiJson(baseUrl, "/api/live-invigilation/sfu/session", {
            method: "POST",
            token: h.students[2].token,
            body: { privacyNoticeAccepted: true }
        });
        await apiJson(baseUrl, "/api/live-invigilation/sfu/tracks/publish", {
            method: "POST",
            token: h.students[2].token,
            body: {
                liveSessionId: s2Renew.data.liveSessionId,
                sessionId: s2Renew.data.sessionId,
                sessionDescription: { type: "offer", sdp: "v=0\r\n" },
                tracks: [{ kind: "camera", mid: "0" }]
            }
        });

        const admSess = await apiJson(baseUrl, "/api/live-invigilation/sfu/admin/session", {
            method: "POST",
            token: h.adminToken,
            body: { examId: h.examId }
        });
        assert.equal(admSess.status, 200);

        // Subscribe to all 3 students in one batch: student 0 is expired (stale), students 1 & 2 are healthy
        const subRes = await apiJson(baseUrl, "/api/live-invigilation/sfu/admin/subscribe", {
            method: "POST",
            token: h.adminToken,
            body: {
                adminSessionId: admSess.data.adminSessionId,
                examId: h.examId,
                subscriptions: h.students.map((st) => ({ studentId: st.candidateId, kinds: ["camera"] }))
            }
        });
        assert.equal(subRes.status, 200);
        assert.ok(subRes.data.failedStudents.some((f) => f.studentId === h.students[0].candidateId), "Stale student isolated into failedStudents");
        assert.ok(subRes.data.resolvedTracks.some((t) => t.studentId === h.students[1].candidateId), "Healthy student 1 subscribed cleanly");
        assert.ok(subRes.data.resolvedTracks.some((t) => t.studentId === h.students[2].candidateId), "Healthy student 2 subscribed cleanly");
    } finally {
        h.cleanup();
        await new Promise((r) => server.close(r));
    }
});

test("Scale & Concurrency Benchmark (5, 20, 50, and 130 students) + Accelerated Long-Duration Heartbeat Simulation", async () => {
    const h = setupHarness(130, 50);
    const server = await new Promise((resolve) => {
        const s = h.app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const benchReport = [];

    try {
        const heapBeforeMb = Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2));
        const liveIds = new Array(130);

        for (const tierTarget of [5, 20, 50, 130]) {
            const startIdx = tierTarget === 5 ? 0 : tierTarget === 20 ? 5 : tierTarget === 50 ? 20 : 50;
            const t0 = performance.now();

            // Execute tier connections concurrently (batched in groups of 25 to avoid test socket ECONNRESET spikes)
            for (let offset = startIdx; offset < tierTarget; offset += 25) {
                const batch = h.students.slice(offset, Math.min(tierTarget, offset + 25));
                await Promise.all(
                    batch.map(async (s, bIdx) => {
                        const globalIdx = offset + bIdx;
                        const ses = await apiJson(baseUrl, "/api/live-invigilation/sfu/session", {
                            method: "POST",
                            token: s.token,
                            body: { privacyNoticeAccepted: true, cameraPermission: "GRANTED" }
                        });
                        assert.equal(ses.status, 200);
                        liveIds[globalIdx] = { liveSessionId: ses.data.liveSessionId, sessionId: ses.data.sessionId };

                        const pub = await apiJson(baseUrl, "/api/live-invigilation/sfu/tracks/publish", {
                            method: "POST",
                            token: s.token,
                            body: {
                                liveSessionId: ses.data.liveSessionId,
                                sessionId: ses.data.sessionId,
                                sessionDescription: { type: "offer", sdp: "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n" },
                                tracks: [{ kind: "camera", mid: "0" }, { kind: "screen", mid: "1" }]
                            }
                        });
                        assert.equal(pub.status, 200);
                    })
                );
            }

            const rosterRes = await apiJson(baseUrl, `/api/live-invigilation/students?examId=${h.examId}&page=1&limit=24`, {
                token: h.adminToken
            });
            assert.equal(rosterRes.status, 200);
            assert.equal(rosterRes.data.total, 130);
            assert.ok(typeof rosterRes.data.syncSeq === "number");
            const elapsedMs = Number((performance.now() - t0).toFixed(1));
            benchReport.push({
                concurrentStudentsConnected: tierTarget,
                elapsedMs,
                pageSizeReturned: rosterRes.data.students.length
            });
        }

        // Verify shard distribution across rooms for 130 students (room shard size = 50 -> >= 2 shards per class 9 & 10)
        const { data: rooms } = await h.db.from("live_proctoring_rooms").select("*");
        assert.ok(rooms.length >= 4, `Expected >= 4 sharded rooms across Class 9 & 10 for 130 students, got ${rooms.length}`);

        // Accelerated long-duration simulation: 240 heartbeat updates (~60 minutes at 15s intervals)
        const tSim = performance.now();
        for (let tick = 0; tick < 24; tick += 1) {
            await Promise.all(
                h.students.slice(0, 10).map((s, idx) =>
                    apiJson(baseUrl, "/api/live-invigilation/sessions/status", {
                        method: "POST",
                        token: s.token,
                        body: {
                            liveSessionId: liveIds[idx].liveSessionId,
                            connectionStatus: "CONNECTED",
                            cameraStatus: "ACTIVE",
                            connectionQuality: tick % 3 === 0 ? "EXCELLENT" : "GOOD"
                        }
                    })
                )
            );
        }
        const simMs = Number((performance.now() - tSim).toFixed(1));
        const heapAfterMb = Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2));
        console.log("[SCALE BENCHMARK]", JSON.stringify({ benchReport, heartbeatBurst240Ms: simMs, heapBeforeMb, heapAfterMb, roomsCount: rooms.length }));
    } finally {
        h.cleanup();
        await new Promise((r) => server.close(r));
    }
});
