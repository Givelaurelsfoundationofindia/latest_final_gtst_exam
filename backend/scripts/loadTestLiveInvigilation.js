process.env.STUDENT_JWT_SECRET = process.env.STUDENT_JWT_SECRET || "loadtest-student-jwt-secret-0123456789abcdef";
process.env.ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET || "loadtest-admin-jwt-secret-0123456789abcdef";
process.env.NODE_ENV = "test";
process.env.LIVE_INVIGILATION_ENABLED = "true";
process.env.CLOUDFLARE_REALTIME_APP_ID = "loadtest-cf-app-id";
process.env.CLOUDFLARE_REALTIME_API_TOKEN = "loadtest-cf-token-0123456789abcdef";
process.env.LIVE_INVIGILATION_ROOM_SHARD_SIZE = "50";

const crypto = require("node:crypto");
const { performance } = require("node:perf_hooks");
const jwt = require("jsonwebtoken");
const { createMemorySupabase } = require("../test/helpers/memorySupabase");
const { createCloudflareFetchMock } = require("../test/helpers/mockCloudflareFetch");

const TOTAL_CANDIDATES = 1500;
const STAGES = [130, 300, 500, 1000, 1500];
const CLASSES = ["6", "7", "8", "9", "10"];

const examId = crypto.randomUUID();
const adminId = crypto.randomUUID();
const now = new Date().toISOString();

const classesRows = CLASSES.map((c) => ({
    id: crypto.randomUUID(),
    exam_id: examId,
    class_name: `Class ${c}`,
    created_at: now
}));

const candidates = [];
const examSessions = [];
const loginSessions = [];
const registrations = [];
const studentJwts = [];

for (let i = 0; i < TOTAL_CANDIDATES; i += 1) {
    const candidateId = crypto.randomUUID();
    const loginSessionId = crypto.randomUUID();
    const studentClass = CLASSES[i % CLASSES.length];
    const classRow = classesRows[i % CLASSES.length];
    const registrationId = `REG-LT-${String(i + 1).padStart(4, "0")}`;

    candidates.push({
        id: candidateId,
        registration_id: registrationId,
        full_name: `Candidate ${i + 1}`,
        student_class: studentClass,
        hall_ticket_number: `HT-${10000 + i}`,
        created_at: now
    });

    examSessions.push({
        id: crypto.randomUUID(),
        candidate_id: candidateId,
        exam_id: examId,
        class_id: classRow.id,
        status: "IN_PROGRESS",
        started_at: now,
        last_activity_at: now,
        proctoring_warning_count: i % 15 === 0 ? 1 : 0
    });

    loginSessions.push({
        candidate_id: candidateId,
        login_session_id: loginSessionId,
        created_at: now,
        last_seen_at: now,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        token_expires_at: new Date(Date.now() + 3600_000).toISOString()
    });

    registrations.push({
        id: crypto.randomUUID(),
        registration_id: registrationId,
        student_class: studentClass,
        payment_status: "SUCCESS"
    });

    studentJwts.push(
        jwt.sign(
            {
                candidateId,
                registrationId,
                studentClass,
                typ: "student",
                loginSessionId
            },
            process.env.STUDENT_JWT_SECRET,
            { algorithm: "HS256", expiresIn: "2h" }
        )
    );
}

const db = createMemorySupabase({
    exams: [
        {
            id: examId,
            exam_code: "GTST-SCALE-1500",
            exam_name: "GTST 1500 Concurrent Scale Exam",
            status: "ACTIVE",
            seconds_per_question: 60,
            exam_start_at: "2026-11-15T09:00:00.000Z",
            duration_minutes: 60,
            created_at: now
        }
    ],
    classes: classesRows,
    admin_users: [
        {
            id: adminId,
            name: "Scale Admin",
            email: "scale@gtst.test",
            password_hash: "unused",
            role: "admin",
            is_active: true
        }
    ],
    exam_candidates: candidates,
    exam_sessions: examSessions,
    exam_events: [],
    student_presence: [],
    student_login_sessions: loginSessions,
    exam_settings: [{ id: 1, key: "default" }],
    live_proctoring_rooms: [],
    live_proctoring_sessions: [],
    live_proctoring_permissions: [],
    live_proctoring_messages: [],
    live_proctoring_calls: [],
    live_proctoring_events: [],
    live_proctoring_admin_actions: []
});

const registrationDb = createMemorySupabase({ registrations });

for (const [file, client] of [["examSupabase.js", db], ["registrationSupabase.js", registrationDb]]) {
    const filename = require.resolve(`../src/config/${file}`);
    require.cache[filename] = { id: filename, filename, loaded: true, exports: client };
}

const app = require("../src/server");

function percentile(values, p) {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
    return Number(sorted[idx].toFixed(2));
}

async function runBatch(items, concurrency, fn) {
    const latencies = [];
    let cursor = 0;
    const workers = Array.from({ length: concurrency }, async () => {
        while (cursor < items.length) {
            const index = cursor;
            cursor += 1;
            const t0 = performance.now();
            await fn(items[index], index);
            latencies.push(performance.now() - t0);
        }
    });
    await Promise.all(workers);
    return latencies;
}

async function main() {
    const cfMock = createCloudflareFetchMock();
    cfMock.install();
    const server = await new Promise((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const adminJwt = jwt.sign({ adminId, role: "admin", typ: "admin" }, process.env.ADMIN_JWT_SECRET, {
        algorithm: "HS256",
        expiresIn: "2h"
    });

    let connectedCount = 0;
    const summaryRows = [];

    try {
        for (const targetStage of STAGES) {
            const sliceIndices = [];
            for (let i = connectedCount; i < targetStage; i += 1) {
                sliceIndices.push(i);
            }

            const tokenLatencies = await runBatch(sliceIndices, 25, async (idx) => {
                const res = await fetch(`${baseUrl}/api/live-invigilation/sfu/session`, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: `Bearer ${studentJwts[idx]}`
                    },
                    body: JSON.stringify({
                        privacyNoticeAccepted: true,
                        cameraPermission: "GRANTED",
                        microphonePermission: "GRANTED",
                        screenSharePermission: "GRANTED"
                    })
                });
                if (res.status !== 200) {
                    throw new Error(`Stage ${targetStage}: SFU session request failed with status ${res.status}`);
                }
                const body = await res.json();
                const pubRes = await fetch(`${baseUrl}/api/live-invigilation/sfu/tracks/publish`, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: `Bearer ${studentJwts[idx]}`
                    },
                    body: JSON.stringify({
                        liveSessionId: body.liveSessionId,
                        sessionId: body.sessionId,
                        sessionDescription: { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n" },
                        tracks: [
                            { kind: "camera", mid: "0" },
                            { kind: "microphone", mid: "1" },
                            { kind: "screen", mid: "2" }
                        ]
                    })
                });
                if (pubRes.status !== 200) {
                    throw new Error(`Stage ${targetStage}: SFU publish failed with status ${pubRes.status}`);
                }
                const joinRes = await fetch(`${baseUrl}/api/live-invigilation/sessions/join`, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: `Bearer ${studentJwts[idx]}`
                    },
                    body: JSON.stringify({ liveSessionId: body.liveSessionId, cameraStatus: "ACTIVE" })
                });
                if (joinRes.status !== 200) {
                    throw new Error(`Stage ${targetStage}: join request failed with status ${joinRes.status}`);
                }
            });

            connectedCount = targetStage;

            // Measure admin dashboard stats + paginated grid + 12-tile Cloudflare SFU multi-student subscribe
            const tStats0 = performance.now();
            const statsRes = await fetch(`${baseUrl}/api/live-invigilation/dashboard/stats?examId=${examId}`, {
                headers: { Authorization: `Bearer ${adminJwt}` }
            });
            const statsJson = await statsRes.json();
            const statsMs = Number((performance.now() - tStats0).toFixed(2));

            const tGrid0 = performance.now();
            const gridRes = await fetch(`${baseUrl}/api/live-invigilation/students?examId=${examId}&page=1&limit=12`, {
                headers: { Authorization: `Bearer ${adminJwt}` }
            });
            const gridJson = await gridRes.json();
            const gridMs = Number((performance.now() - tGrid0).toFixed(2));

            const tSub0 = performance.now();
            const admSessRes = await fetch(`${baseUrl}/api/live-invigilation/sfu/admin/session`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${adminJwt}`
                },
                body: JSON.stringify({ examId })
            });
            const admSess = await admSessRes.json();
            const subRes = await fetch(`${baseUrl}/api/live-invigilation/sfu/admin/subscribe`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${adminJwt}`
                },
                body: JSON.stringify({
                    adminSessionId: admSess.adminSessionId,
                    examId,
                    subscriptions: gridJson.students.map((s) => ({ studentId: s.candidateId, kinds: ["camera", "screen"] }))
                })
            });
            const subJson = await subRes.json();
            if (!subJson.success || !Array.isArray(subJson.tracks) || subJson.tracks.length !== 24) {
                throw new Error(`Stage ${targetStage}: expected 24 subscribed tracks, got ${subJson.tracks?.length}`);
            }
            await fetch(`${baseUrl}/api/live-invigilation/sfu/admin/renegotiate`, {
                method: "PUT",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${adminJwt}`
                },
                body: JSON.stringify({
                    adminSessionId: admSess.adminSessionId,
                    sessionDescription: { type: "answer", sdp: "v=0\r\n" }
                })
            });
            await fetch(`${baseUrl}/api/live-invigilation/sfu/admin/disconnect`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${adminJwt}`
                },
                body: JSON.stringify({ adminSessionId: admSess.adminSessionId })
            });
            const subMs = Number((performance.now() - tSub0).toFixed(2));

            const roomsCount = db.db.tables.live_proctoring_rooms.length;
            summaryRows.push({
                stageStudents: targetStage,
                videoConnected: statsJson.stats.videoConnected,
                activeRooms: roomsCount,
                sfuFlowP50Ms: percentile(tokenLatencies, 50),
                sfuFlowP95Ms: percentile(tokenLatencies, 95),
                adminStatsMs: statsMs,
                adminGridPageMs: gridMs,
                admin12TileSfuSubMs: subMs,
                heapUsedMB: Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(1))
            });
        }

        console.log("\n=== Progressive Cloudflare SFU Load Benchmark (130 -> 1,500 Concurrent Students) ===");
        console.table(summaryRows);
    } finally {
        cfMock.restore();
        await new Promise((resolve) => server.close(resolve));
    }
}

main().catch((err) => {
    console.error("Load test failed:", err);
    process.exitCode = 1;
});

