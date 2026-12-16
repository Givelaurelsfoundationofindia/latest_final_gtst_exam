process.env.STUDENT_JWT_SECRET = process.env.STUDENT_JWT_SECRET || "test-student-jwt-secret-0123456789abcdef";
process.env.ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET || "test-admin-jwt-secret-0123456789abcdef";
process.env.NODE_ENV = "test";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const { createMemorySupabase } = require("./helpers/memorySupabase");
const { createCloudflareFetchMock } = require("./helpers/mockCloudflareFetch");

const ids = {
    exam: crypto.randomUUID(),
    cls: crypto.randomUUID(),
    subject: crypto.randomUUID(),
    question: crypto.randomUUID(),
    admin: crypto.randomUUID(),
    studentA: crypto.randomUUID(),
    studentB: crypto.randomUUID()
};

const now = new Date().toISOString();
const seed = {
    exams: [
        {
            id: ids.exam,
            exam_code: "GTST-LIVE-2026",
            exam_name: "GTST Live Invigilation Test Exam",
            status: "ACTIVE",
            seconds_per_question: 60,
            exam_start_at: "2026-11-15T09:00:00.000Z",
            duration_minutes: 60,
            created_at: now
        }
    ],
    classes: [
        {
            id: ids.cls,
            exam_id: ids.exam,
            class_name: "Class 10",
            created_at: now
        }
    ],
    subjects: [
        {
            id: ids.subject,
            class_id: ids.cls,
            subject_name: "Science",
            display_order: 1
        }
    ],
    questions: [
        {
            id: ids.question,
            subject_id: ids.subject,
            question_text: "Sample question?",
            option_a: "A",
            option_b: "B",
            option_c: "C",
            option_d: "D",
            correct_option: "A",
            created_at: now
        }
    ],
    exam_attempt_questions: [],
    exam_answers: [],
    exam_preflight: [],
    system_check_screenshots: [],
    admin_users: [
        {
            id: ids.admin,
            name: "Chief Invigilator",
            email: "invigilator@gtst.test",
            password_hash: "unused",
            role: "admin",
            is_active: true
        }
    ],
    exam_candidates: [
        {
            id: ids.studentA,
            registration_id: "REG-LIVE-001",
            full_name: "Aarav Sharma",
            student_class: "10",
            hall_ticket_number: "HT-1001",
            aadhaar_hash: "secret-aadhaar-hash-a",
            date_of_birth: "2010-05-12",
            created_at: now
        },
        {
            id: ids.studentB,
            registration_id: "REG-LIVE-002",
            full_name: "Diya Nair",
            student_class: "Class 10",
            hall_ticket_number: "HT-1002",
            aadhaar_hash: "secret-aadhaar-hash-b",
            date_of_birth: "2010-08-19",
            created_at: now
        }
    ],
    exam_sessions: [
        {
            id: crypto.randomUUID(),
            candidate_id: ids.studentA,
            exam_id: ids.exam,
            class_id: ids.cls,
            status: "IN_PROGRESS",
            started_at: now,
            last_activity_at: now,
            proctoring_warning_count: 1
        }
    ],
    exam_events: [],
    student_presence: [
        { candidate_id: ids.studentA, stage: "IN_EXAM", updated_at: now },
        { candidate_id: ids.studentB, stage: "LOGGED_IN", updated_at: now }
    ],
    student_login_sessions: [],
    exam_settings: [{ id: 1, key: "default" }],
    live_proctoring_rooms: [],
    live_proctoring_sessions: [],
    live_proctoring_permissions: [],
    live_proctoring_messages: [],
    live_proctoring_calls: [],
    live_proctoring_events: [],
    live_proctoring_admin_actions: []
};

const db = createMemorySupabase(seed);
const registrationDb = createMemorySupabase({
    registrations: [
        { id: crypto.randomUUID(), registration_id: "REG-LIVE-001", student_class: "10", payment_status: "SUCCESS" },
        { id: crypto.randomUUID(), registration_id: "REG-LIVE-002", student_class: "10", payment_status: "SUCCESS" }
    ]
});

for (const [file, client] of [["examSupabase.js", db], ["registrationSupabase.js", registrationDb]]) {
    const filename = require.resolve(`../src/config/${file}`);
    require.cache[filename] = { id: filename, filename, loaded: true, exports: client };
}

const app = require("../src/server");

let server;
let baseUrl;
const CF_APP_ID = "test-cf-app-id";
const CF_API_TOKEN = "test-cf-api-token-0123456789abcdef";
const cfMock = createCloudflareFetchMock();

function enableCloudflareEnv() {
    process.env.LIVE_INVIGILATION_ENABLED = "true";
    process.env.CLOUDFLARE_REALTIME_APP_ID = CF_APP_ID;
    process.env.CLOUDFLARE_REALTIME_API_TOKEN = CF_API_TOKEN;
}

function issueStudentTokenForTest(candidateId, registrationId = "REG-LIVE-001", studentClass = "10") {
    const lease = {
        candidate_id: candidateId,
        login_session_id: crypto.randomUUID(),
        created_at: now,
        last_seen_at: now,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
        token_expires_at: new Date(Date.now() + 3_600_000).toISOString()
    };
    db.db.tables.student_login_sessions = db.db.tables.student_login_sessions.filter((s) => s.candidate_id !== candidateId);
    db.db.tables.student_login_sessions.push(lease);

    return jwt.sign(
        {
            candidateId,
            registrationId,
            studentClass,
            typ: "student",
            loginSessionId: lease.login_session_id
        },
        process.env.STUDENT_JWT_SECRET,
        { algorithm: "HS256", expiresIn: "1h" }
    );
}

function issueAdminJwt() {
    return jwt.sign(
        { adminId: ids.admin, role: "admin", typ: "admin" },
        process.env.ADMIN_JWT_SECRET,
        { algorithm: "HS256", expiresIn: "1h" }
    );
}

async function api(path, { method = "GET", token = null, body = undefined, headers = {} } = {}) {
    const reqHeaders = { ...headers };
    if (token) reqHeaders.Authorization = `Bearer ${token}`;
    if (body !== undefined && typeof body !== "string" && !reqHeaders["Content-Type"]) {
        reqHeaders["Content-Type"] = "application/json";
    }
    const encodedBody = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: reqHeaders,
        ...(encodedBody !== undefined ? { body: encodedBody } : {})
    });
    const text = await response.text();
    let json = null;
    try {
        json = text ? JSON.parse(text) : null;
    } catch {
        json = text;
    }
    return { status: response.status, json };
}

test.before(async () => {
    cfMock.install();
    await new Promise((resolve) => {
        server = app.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
    cfMock.restore();
    await new Promise((resolve) => server.close(resolve));
});

test("Feature flag disabled returns 503 for live invigilation routes while existing exam/health routes keep working", async () => {
    delete process.env.LIVE_INVIGILATION_ENABLED;
    delete process.env.CLOUDFLARE_REALTIME_APP_ID;
    delete process.env.CLOUDFLARE_REALTIME_API_TOKEN;

    const studentJwt = issueStudentTokenForTest(ids.studentA, "REG-LIVE-001", "10");
    const adminJwt = issueAdminJwt();

    const config = await api("/api/live-invigilation/config");
    assert.equal(config.status, 200);
    assert.equal(config.json.enabled, false);
    assert.equal(config.json.configured, false);

    const tokenRes = await api("/api/live-invigilation/sessions/token", {
        method: "POST",
        token: studentJwt,
        body: { privacyNoticeAccepted: true }
    });
    assert.equal(tokenRes.status, 503);
    assert.equal(tokenRes.json.code, "LIVE_INVIGILATION_DISABLED");

    const chatRes = await api("/api/live-invigilation/messages", {
        method: "POST",
        token: adminJwt,
        body: { studentId: ids.studentA, messageText: "Hello" }
    });
    assert.equal(chatRes.status, 503);
    assert.equal(chatRes.json.code, "LIVE_INVIGILATION_DISABLED");

    const callRes = await api("/api/live-invigilation/calls/request", {
        method: "POST",
        token: adminJwt,
        body: { studentId: ids.studentA }
    });
    assert.equal(callRes.status, 503);
    assert.equal(callRes.json.code, "LIVE_INVIGILATION_DISABLED");

    // Existing routes remain unaffected
    const health = await api("/api/health");
    assert.equal(health.status, 200);
    const branding = await api("/api/exam/branding");
    assert.equal(branding.status, 200);
    const examInfo = await api("/api/exam/info", { token: studentJwt });
    assert.equal(examInfo.status, 200);
    assert.equal(examInfo.json.success, true);
});

test("Missing Cloudflare credentials return 503 CLOUDFLARE_NOT_CONFIGURED cleanly without orphaned state", async () => {
    process.env.LIVE_INVIGILATION_ENABLED = "true";
    delete process.env.CLOUDFLARE_REALTIME_APP_ID;
    delete process.env.CLOUDFLARE_REALTIME_API_TOKEN;

    const studentJwt = issueStudentTokenForTest(ids.studentA, "REG-LIVE-001", "10");
    const adminJwt = issueAdminJwt();

    const cfg = await api("/api/live-invigilation/config");
    assert.equal(cfg.status, 200);
    assert.equal(cfg.json.enabled, true);
    assert.equal(cfg.json.configured, false);
    assert.equal(cfg.json.sfuProvider, "cloudflare-realtime");

    const tokenRes = await api("/api/live-invigilation/sfu/session", {
        method: "POST",
        token: studentJwt,
        body: { privacyNoticeAccepted: true }
    });
    assert.equal(tokenRes.status, 503);
    assert.equal(tokenRes.json.code, "CLOUDFLARE_NOT_CONFIGURED");
    assert.equal(db.db.tables.live_proctoring_sessions.length, 0);

    const callRes = await api("/api/live-invigilation/calls/request", {
        method: "POST",
        token: adminJwt,
        body: { studentId: ids.studentA }
    });
    assert.equal(callRes.status, 503);
    assert.equal(callRes.json.code, "CLOUDFLARE_NOT_CONFIGURED");
    assert.equal(db.db.tables.live_proctoring_calls.length, 0);
});

test("Student Cloudflare SFU session enforces zero PII, DB persistence, track publish/close, and shard overflow rooms", async () => {
    enableCloudflareEnv();
    process.env.LIVE_INVIGILATION_ROOM_SHARD_SIZE = "10";

    const studentAJwt = issueStudentTokenForTest(ids.studentA, "REG-LIVE-001", "10");

    const issued = await api("/api/live-invigilation/sfu/session", {
        method: "POST",
        token: studentAJwt,
        body: {
            privacyNoticeAccepted: true,
            cameraPermission: "GRANTED",
            microphonePermission: "GRANTED"
        }
    });
    assert.equal(issued.status, 200);
    assert.equal(issued.json.success, true);
    assert.equal(issued.json.sfuProvider, "cloudflare-realtime");
    assert.match(issued.json.sessionId, /^cf_sess_/);
    assert.ok(Array.isArray(issued.json.iceServers) && issued.json.iceServers.length >= 1);
    assert.match(issued.json.roomName, /_c10_SLOT_.*_s0$/);
    assert.ok(issued.json.privacyNotice?.retentionPolicy);

    const serializedSession = JSON.stringify(issued.json).toLowerCase();
    assert.equal(serializedSession.includes("aadhaar"), false);
    assert.equal(serializedSession.includes("2010-05-12"), false);
    assert.equal(serializedSession.includes(CF_API_TOKEN.toLowerCase()), false);

    // Publish camera + microphone + screen share tracks over Cloudflare SFU
    const pubRes = await api("/api/live-invigilation/sfu/tracks/publish", {
        method: "POST",
        token: studentAJwt,
        body: {
            liveSessionId: issued.json.liveSessionId,
            sessionId: issued.json.sessionId,
            sessionDescription: { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n" },
            tracks: [
                { kind: "camera", mid: "0" },
                { kind: "microphone", mid: "1" },
                { kind: "screen", mid: "2" }
            ]
        }
    });
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.json.sessionDescription.type, "answer");
    assert.equal(pubRes.json.tracks.length, 3);

    const sfuStatus = await api("/api/live-invigilation/sfu/session/status", { token: studentAJwt });
    assert.equal(sfuStatus.status, 200);
    assert.equal(sfuStatus.json.tracks.camera.kind, "camera");
    assert.equal(sfuStatus.json.tracks.microphone.kind, "microphone");
    assert.equal(sfuStatus.json.tracks.screen.kind, "screen");

    // Close screen share track while keeping camera ACTIVE
    const closedScreen = await api("/api/live-invigilation/sfu/tracks/close", {
        method: "PUT",
        token: studentAJwt,
        body: {
            liveSessionId: issued.json.liveSessionId,
            sessionId: issued.json.sessionId,
            kinds: ["screen"],
            force: true,
            stopReason: "student_stopped"
        }
    });
    assert.equal(closedScreen.status, 200);
    assert.equal(closedScreen.json.closed, true);

    // Join & status updates
    const joined = await api("/api/live-invigilation/sessions/join", {
        method: "POST",
        token: studentAJwt,
        body: {
            liveSessionId: issued.json.liveSessionId,
            cameraStatus: "ACTIVE",
            cameraPermission: "GRANTED",
            dedupeKey: "join-1"
        }
    });
    assert.equal(joined.status, 200);
    assert.equal(joined.json.session.connection_status, "CONNECTED");
    assert.equal(joined.json.session.camera_status, "ACTIVE");

    const updated = await api("/api/live-invigilation/sessions/status", {
        method: "POST",
        token: studentAJwt,
        body: {
            liveSessionId: issued.json.liveSessionId,
            connectionStatus: "RECONNECTING",
            cameraStatus: "DISABLED",
            dedupeKey: "cam-drop-1"
        }
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.session.connection_status, "RECONNECTING");

    // Pre-fill shard 0 up to 10 participants and confirm Student B routes into _s1
    const room0 = db.db.tables.live_proctoring_rooms[0];
    for (let i = 0; i < 9; i += 1) {
        db.db.tables.live_proctoring_sessions.push({
            id: crypto.randomUUID(),
            candidate_id: crypto.randomUUID(),
            exam_id: ids.exam,
            room_id: room0.id,
            livekit_identity: `student:fill-${i}`,
            slot_key: room0.slot_key,
            slot_label: room0.slot_label,
            connection_status: "CONNECTED",
            camera_status: "ACTIVE",
            mic_permission_status: "PROMPT",
            started_at: now,
            ended_at: null,
            created_at: now,
            updated_at: now
        });
    }

    const studentBJwt = issueStudentTokenForTest(ids.studentB, "REG-LIVE-002", "Class 10");
    const issuedB = await api("/api/live-invigilation/sessions/token", {
        method: "POST",
        token: studentBJwt,
        body: { privacyNoticeAccepted: true, cameraPermission: "GRANTED" }
    });
    assert.equal(issuedB.status, 200);
    assert.match(issuedB.json.roomName, /_c10_SLOT_.*_s1$/);
    assert.notEqual(issuedB.json.roomName, issued.json.roomName);

    // Leave cleans up cleanly and records disconnect
    const leftB = await api("/api/live-invigilation/sessions/leave", {
        method: "POST",
        token: studentBJwt,
        body: { liveSessionId: issuedB.json.liveSessionId, dedupeKey: "leave-b-1" }
    });
    assert.equal(leftB.status, 200);
    assert.equal(leftB.json.session.connection_status, "DISCONNECTED");

    // Re-set Student A active for later tests and clean up dummy fill sessions
    db.db.tables.live_proctoring_sessions = db.db.tables.live_proctoring_sessions.filter(
        (s) => s.candidate_id === ids.studentA || s.candidate_id === ids.studentB
    );
    await api("/api/live-invigilation/sessions/join", {
        method: "POST",
        token: studentAJwt,
        body: { liveSessionId: issued.json.liveSessionId, cameraStatus: "ACTIVE" }
    });
});

test("Cross-role isolation, SFU session ownership, admin-only initiation, and UUID checks are strictly enforced", async () => {
    enableCloudflareEnv();

    const studentAJwt = issueStudentTokenForTest(ids.studentA, "REG-LIVE-001", "10");
    const studentBJwt = issueStudentTokenForTest(ids.studentB, "REG-LIVE-002", "Class 10");
    const adminJwt = issueAdminJwt();

    // Student cannot call admin endpoints (including SFU subscribe & session creation)
    for (const [method, path, body] of [
        ["GET", "/api/live-invigilation/students"],
        ["POST", "/api/live-invigilation/sfu/admin/session", { examId: ids.exam }],
        ["GET", `/api/live-invigilation/sfu/admin/tracks?examId=${ids.exam}`],
        ["POST", "/api/live-invigilation/sfu/admin/subscribe", { adminSessionId: "forged", subscriptions: [{ studentId: ids.studentA, kinds: ["camera"] }] }],
        ["POST", "/api/live-invigilation/messages", { studentId: ids.studentA, messageText: "hi" }],
        ["POST", "/api/live-invigilation/calls/request", { studentId: ids.studentA }],
        ["GET", "/api/live-invigilation/activity"]
    ]) {
        const res = await api(path, { method, token: studentAJwt, body });
        assert.equal(res.status, 401, `${method} ${path} should reject student token`);
    }

    // Student B cannot spoof Student A's liveSessionId or Cloudflare sessionId
    const sessA = db.db.tables.live_proctoring_sessions.find((s) => s.candidate_id === ids.studentA);
    const spoofPublish = await api("/api/live-invigilation/sfu/tracks/publish", {
        method: "POST",
        token: studentBJwt,
        body: {
            liveSessionId: sessA.id,
            sessionId: sessA.browser_info.sfu.studentSessionId,
            sessionDescription: { type: "offer", sdp: "v=0\r\n" },
            tracks: [{ kind: "camera", mid: "0" }]
        }
    });
    assert.ok(spoofPublish.status === 403 || spoofPublish.status === 404);

    // Admin cannot subscribe to a student from another exam (unauthorized subscription)
    const adminSess = await api("/api/live-invigilation/sfu/admin/session", {
        method: "POST",
        token: adminJwt,
        body: { examId: ids.exam }
    });
    assert.equal(adminSess.status, 200);
    const otherStudentId = crypto.randomUUID();
    const unauthSub = await api("/api/live-invigilation/sfu/admin/subscribe", {
        method: "POST",
        token: adminJwt,
        body: {
            adminSessionId: adminSess.json.adminSessionId,
            examId: ids.exam,
            subscriptions: [{ studentId: otherStudentId, kinds: ["camera"] }]
        }
    });
    assert.equal(unauthSub.status, 403);
    assert.equal(unauthSub.json.code, "UNAUTHORIZED_STUDENT_SUBSCRIPTION");

    // Student cannot start a conversation independently
    const uninitiatedReply = await api("/api/live-invigilation/messages/reply", {
        method: "POST",
        token: studentAJwt,
        body: { messageText: "Can I start a chat?" }
    });
    assert.equal(uninitiatedReply.status, 403);
    assert.equal(uninitiatedReply.json.code, "ADMIN_INITIATION_REQUIRED");

    // Invalid UUIDs fail fast at router.param
    const badStudentParam = await api("/api/live-invigilation/students/not-a-uuid", { token: adminJwt });
    assert.equal(badStudentParam.status, 400);
    const badCallParam = await api("/api/live-invigilation/calls/not-a-uuid/end", { method: "POST", token: adminJwt });
    assert.equal(badCallParam.status, 400);
});

test("Admin-initiated two-way text communication tracks SENT -> DELIVERED -> READ and dedupes replies", async () => {
    process.env.LIVE_INVIGILATION_ENABLED = "true";
    const studentAJwt = issueStudentTokenForTest(ids.studentA, "REG-LIVE-001", "10");
    const adminJwt = issueAdminJwt();

    const sent = await api("/api/live-invigilation/messages", {
        method: "POST",
        token: adminJwt,
        body: { studentId: ids.studentA, messageText: "Please look directly at your screen." }
    });
    assert.equal(sent.status, 201);
    assert.equal(sent.json.message.delivery_status, "SENT");
    assert.equal(sent.json.message.sender_role, "ADMIN");

    const inbox = await api("/api/live-invigilation/inbox", { token: studentAJwt });
    assert.equal(inbox.status, 200);
    assert.equal(inbox.json.conversationExists, true);
    assert.equal(inbox.json.messages.length, 1);
    assert.equal(inbox.json.messages[0].delivery_status, "DELIVERED");

    const clientMessageId = crypto.randomUUID();
    const reply1 = await api("/api/live-invigilation/messages/reply", {
        method: "POST",
        token: studentAJwt,
        body: { messageText: "Yes, camera adjusted.", clientMessageId }
    });
    assert.equal(reply1.status, 201);
    assert.equal(reply1.json.message.sender_role, "STUDENT");

    const replyDup = await api("/api/live-invigilation/messages/reply", {
        method: "POST",
        token: studentAJwt,
        body: { messageText: "Yes, camera adjusted.", clientMessageId }
    });
    assert.equal(replyDup.status, 200);
    assert.equal(replyDup.json.duplicate, true);
    assert.equal(replyDup.json.message.id, reply1.json.message.id);

    const thread = await api(`/api/live-invigilation/messages/${ids.studentA}`, { token: adminJwt });
    assert.equal(thread.status, 200);
    assert.equal(thread.json.messages.length, 2);
    assert.equal(thread.json.messages[1].delivery_status, "READ");
});

test("Admin-initiated two-way audio enforces permissions, duplicate guards, Cloudflare SFU call sessions, and clean termination", async () => {
    enableCloudflareEnv();

    const studentAJwt = issueStudentTokenForTest(ids.studentA, "REG-LIVE-001", "10");
    const studentBJwt = issueStudentTokenForTest(ids.studentB, "REG-LIVE-002", "Class 10");
    const adminJwt = issueAdminJwt();

    // Admin requests audio call with Student A
    const requested = await api("/api/live-invigilation/calls/request", {
        method: "POST",
        token: adminJwt,
        body: { studentId: ids.studentA, reason: "Desk check" }
    });
    assert.equal(requested.status, 201);
    const callId = requested.json.call.id;
    assert.equal(requested.json.call.call_status, "REQUESTED");
    assert.equal(requested.json.audio.sfuProvider, "cloudflare-realtime");
    assert.match(requested.json.audio.sessionId, /^cf_sess_/);
    assert.equal(requested.json.audio.roomName, `gtst_call_${callId}`);

    const adminPub = await api("/api/live-invigilation/sfu/admin/audio-call/publish", {
        method: "POST",
        token: adminJwt,
        body: {
            callId,
            adminSessionId: requested.json.audio.sessionId,
            mid: "0",
            sessionDescription: { type: "offer", sdp: "v=0\r\n" }
        }
    });
    assert.equal(adminPub.status, 200);
    assert.equal(adminPub.json.success, true);

    // Duplicate open call blocked with 409
    const dupCall = await api("/api/live-invigilation/calls/request", {
        method: "POST",
        token: adminJwt,
        body: { studentId: ids.studentA }
    });
    assert.equal(dupCall.status, 409);
    assert.equal(dupCall.json.code, "CALL_ALREADY_OPEN");

    // Student B cannot accept, decline, or end Student A's call
    assert.equal((await api(`/api/live-invigilation/calls/${callId}/accept`, { method: "POST", token: studentBJwt })).status, 403);
    assert.equal((await api(`/api/live-invigilation/calls/${callId}/decline`, { method: "POST", token: studentBJwt })).status, 403);
    assert.equal((await api(`/api/live-invigilation/calls/${callId}/end`, { method: "POST", token: studentBJwt })).status, 403);

    // Student A accepts call -> receives Cloudflare SFU audio session and exchanges tracks bidirectionally
    const accepted = await api(`/api/live-invigilation/calls/${callId}/accept`, {
        method: "POST",
        token: studentAJwt
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.json.call.call_status, "ACTIVE");
    assert.equal(accepted.json.audio.sfuProvider, "cloudflare-realtime");
    assert.match(accepted.json.audio.sessionId, /^cf_sess_/);

    const stuAudioPub = await api("/api/live-invigilation/sfu/tracks/publish", {
        method: "POST",
        token: studentAJwt,
        body: {
            callId,
            sessionId: accepted.json.audio.sessionId,
            sessionDescription: { type: "offer", sdp: "v=0\r\n" },
            tracks: [{ kind: "call_audio", mid: "0" }]
        }
    });
    assert.equal(stuAudioPub.status, 200);

    const stuAudioSub = await api("/api/live-invigilation/sfu/audio-call/subscribe", {
        method: "POST",
        token: studentAJwt,
        body: { callId, sessionId: accepted.json.audio.sessionId }
    });
    assert.equal(stuAudioSub.status, 200);
    assert.equal(stuAudioSub.json.waitingForAdmin, false);
    assert.equal(stuAudioSub.json.requiresImmediateRenegotiation, true);

    const admAudioSub = await api("/api/live-invigilation/sfu/admin/audio-call/subscribe", {
        method: "POST",
        token: adminJwt,
        body: { callId, adminSessionId: requested.json.audio.sessionId }
    });
    assert.equal(admAudioSub.status, 200);
    assert.equal(admAudioSub.json.waitingForStudent, false);
    assert.equal(admAudioSub.json.requiresImmediateRenegotiation, true);

    // Admin ends call via dual-auth endpoint
    const ended = await api(`/api/live-invigilation/calls/${callId}/end`, {
        method: "POST",
        token: adminJwt
    });
    assert.equal(ended.status, 200);
    assert.equal(ended.json.call.call_status, "ENDED");
    assert.equal(ended.json.call.ended_by, "ADMIN");
    assert.equal(typeof ended.json.call.duration_seconds, "number");

    // Request call for Student B and test Decline + Student-initiated End flow
    const reqB = await api("/api/live-invigilation/calls/request", {
        method: "POST",
        token: adminJwt,
        body: { studentId: ids.studentB }
    });
    assert.equal(reqB.status, 201);
    const declineB = await api(`/api/live-invigilation/calls/${reqB.json.call.id}/decline`, {
        method: "POST",
        token: studentBJwt,
        body: { microphonePermission: "DENIED" }
    });
    assert.equal(declineB.status, 200);
    assert.equal(declineB.json.call.call_status, "DECLINED");

    // Re-request B, accept B, and verify only Admin can end the active call (student end rejected with 403)
    const reqB2 = await api("/api/live-invigilation/calls/request", {
        method: "POST",
        token: adminJwt,
        body: { studentId: ids.studentB }
    });
    assert.equal(reqB2.status, 201);
    assert.equal((await api(`/api/live-invigilation/calls/${reqB2.json.call.id}/accept`, { method: "POST", token: studentBJwt })).status, 200);
    const endedByStudent = await api(`/api/live-invigilation/calls/${reqB2.json.call.id}/end`, {
        method: "POST",
        token: studentBJwt
    });
    assert.equal(endedByStudent.status, 403);
    assert.equal(endedByStudent.json.code, "ADMIN_ONLY_CALL_END");

    const endedByAdmin = await api(`/api/live-invigilation/calls/${reqB2.json.call.id}/end`, {
        method: "POST",
        token: adminJwt
    });
    assert.equal(endedByAdmin.status, 200);
    assert.equal(endedByAdmin.json.call.call_status, "ENDED");
    assert.equal(endedByAdmin.json.call.ended_by, "ADMIN");
});

test("Admin overview, roster filters, individual detail, Cloudflare SFU subscription, calls, and activity history work", async () => {
    enableCloudflareEnv();

    const adminJwt = issueAdminJwt();

    const examsRes = await api("/api/live-invigilation/exams", { token: adminJwt });
    assert.equal(examsRes.status, 200);
    assert.ok(examsRes.json.exams.length >= 1);

    const statsRes = await api(`/api/live-invigilation/dashboard/stats?examId=${ids.exam}`, { token: adminJwt });
    assert.equal(statsRes.status, 200);
    assert.equal(statsRes.json.stats.totalEligible, 2);
    assert.equal(statsRes.json.stats.currentlyWriting, 1);
    assert.equal(statsRes.json.stats.videoConnected, 1);

    const rosterRes = await api(`/api/live-invigilation/students?examId=${ids.exam}&search=HT-1001`, { token: adminJwt });
    assert.equal(rosterRes.status, 200);
    assert.equal(rosterRes.json.total, 1);
    assert.equal(rosterRes.json.students[0].candidateId, ids.studentA);

    const detailRes = await api(`/api/live-invigilation/students/${ids.studentA}?examId=${ids.exam}`, { token: adminJwt });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.json.student.registrationId, "REG-LIVE-001");

    const eventsRes = await api(`/api/live-invigilation/students/${ids.studentA}/events?examId=${ids.exam}`, { token: adminJwt });
    assert.equal(eventsRes.status, 200);
    assert.ok(eventsRes.json.events.length >= 1);

    const adminSfuRes = await api("/api/live-invigilation/sfu/admin/session", {
        method: "POST",
        token: adminJwt,
        body: { studentId: ids.studentA, examId: ids.exam }
    });
    assert.equal(adminSfuRes.status, 200);
    assert.equal(adminSfuRes.json.sfuProvider, "cloudflare-realtime");
    assert.match(adminSfuRes.json.adminSessionId, /^cf_sess_/);

    const subRes = await api("/api/live-invigilation/sfu/admin/subscribe", {
        method: "POST",
        token: adminJwt,
        body: {
            adminSessionId: adminSfuRes.json.adminSessionId,
            examId: ids.exam,
            subscriptions: [{ studentId: ids.studentA, kinds: ["camera"] }],
            auditIndividual: true
        }
    });
    assert.equal(subRes.status, 200);
    assert.equal(subRes.json.requiresImmediateRenegotiation, true);
    assert.equal(subRes.json.tracks[0].studentId, ids.studentA);
    assert.equal(subRes.json.tracks[0].kind, "camera");

    const renRes = await api("/api/live-invigilation/sfu/admin/renegotiate", {
        method: "PUT",
        token: adminJwt,
        body: {
            adminSessionId: adminSfuRes.json.adminSessionId,
            sessionDescription: { type: "answer", sdp: "v=0\r\n" }
        }
    });
    assert.equal(renRes.status, 200);

    const callsRes = await api(`/api/live-invigilation/calls?examId=${ids.exam}`, { token: adminJwt });
    assert.equal(callsRes.status, 200);
    assert.ok(callsRes.json.calls.length >= 3);

    const activityRes = await api(`/api/live-invigilation/activity?examId=${ids.exam}`, { token: adminJwt });
    assert.equal(activityRes.status, 200);
    assert.ok(activityRes.json.activities.some((a) => a.action_type === "VIEW_INDIVIDUAL_STUDENT"));
});

test("Legacy LiveKit webhook returns 410 LIVEKIT_DEPRECATED cleanly", async () => {
    enableCloudflareEnv();
    const res = await api("/api/live-invigilation/webhooks/livekit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "evt_legacy", event: "track_unpublished" })
    });
    assert.equal(res.status, 410);
    assert.equal(res.json.code, "LIVEKIT_DEPRECATED");
});

test("Screen sharing lifecycle, multi-student streams, interruptions, track close, and admin view audits work securely", async () => {
    enableCloudflareEnv();

    const studentAJwt = issueStudentTokenForTest(ids.studentA, "REG-LIVE-001", "10");
    const studentBJwt = issueStudentTokenForTest(ids.studentB, "REG-LIVE-002", "Class 10");
    const adminJwt = issueAdminJwt();

    // Restore Student A camera active and ensure Student B also joins
    const tokenA = await api("/api/live-invigilation/sessions/token", {
        method: "POST",
        token: studentAJwt,
        body: {
            privacyNoticeAccepted: true,
            cameraPermission: "GRANTED",
            screenSharePermission: "PROMPT",
            deviceInfo: { platform: "Win32", mobile: false, deviceType: "desktop" },
            browserInfo: { name: "Chrome", os: "Windows", screenShareSupported: true }
        }
    });
    assert.equal(tokenA.status, 200);
    const liveSessionA = tokenA.json.liveSessionId;
    await api("/api/live-invigilation/sessions/join", {
        method: "POST",
        token: studentAJwt,
        body: { liveSessionId: liveSessionA, cameraStatus: "ACTIVE", cameraPermission: "GRANTED" }
    });

    const tokenB = await api("/api/live-invigilation/sessions/token", {
        method: "POST",
        token: studentBJwt,
        body: {
            privacyNoticeAccepted: true,
            cameraPermission: "GRANTED",
            screenSharePermission: "PROMPT",
            deviceInfo: { platform: "MacIntel", mobile: false, deviceType: "desktop" },
            browserInfo: { name: "Edge", os: "macOS", screenShareSupported: true }
        }
    });
    assert.equal(tokenB.status, 200);
    const liveSessionB = tokenB.json.liveSessionId;
    await api("/api/live-invigilation/sessions/join", {
        method: "POST",
        token: studentBJwt,
        body: { liveSessionId: liveSessionB, cameraStatus: "ACTIVE", cameraPermission: "GRANTED" }
    });

    // Cross-student tampering check: Student B cannot mutate Student A's screen share
    const spoofAttempt = await api("/api/live-invigilation/screen-share/event", {
        method: "POST",
        token: studentBJwt,
        body: { liveSessionId: liveSessionA, status: "ACTIVE" }
    });
    assert.equal(spoofAttempt.status, 404);

    // 1. Student A denies screen share permission first, then grants and starts sharing
    const deniedRes = await api("/api/live-invigilation/screen-share/event", {
        method: "POST",
        token: studentAJwt,
        body: {
            liveSessionId: liveSessionA,
            status: "DENIED",
            permissionStatus: "DENIED",
            stopReason: "permission_denied",
            dedupeKey: "deny-a-1"
        }
    });
    assert.equal(deniedRes.status, 200);
    assert.equal(deniedRes.json.session.screen_share_status, "DENIED");

    // Multiple students start screen sharing while cameras stay ACTIVE
    const startA = await api("/api/live-invigilation/screen-share/event", {
        method: "POST",
        token: studentAJwt,
        body: {
            liveSessionId: liveSessionA,
            status: "ACTIVE",
            permissionStatus: "GRANTED",
            connectionQuality: "EXCELLENT",
            browserInfo: { name: "Chrome", os: "Windows", screenShareSupported: true, displaySurface: "monitor" },
            dedupeKey: "start-a-1"
        }
    });
    assert.equal(startA.status, 200);
    assert.equal(startA.json.session.screen_share_status, "ACTIVE");
    assert.equal(startA.json.session.camera_status, "ACTIVE");
    assert.equal(startA.json.session.connection_quality, "EXCELLENT");

    const startB = await api("/api/live-invigilation/screen-share/event", {
        method: "POST",
        token: studentBJwt,
        body: {
            liveSessionId: liveSessionB,
            status: "ACTIVE",
            permissionStatus: "GRANTED",
            connectionQuality: "GOOD",
            dedupeKey: "start-b-1"
        }
    });
    assert.equal(startB.status, 200);

    // 2. Network interruption + reconnect for Student A
    const interruptA = await api("/api/live-invigilation/sessions/status", {
        method: "POST",
        token: studentAJwt,
        body: {
            liveSessionId: liveSessionA,
            connectionStatus: "RECONNECTING",
            cameraStatus: "ACTIVE",
            screenShareStatus: "INTERRUPTED",
            connectionQuality: "POOR",
            stopReason: "network_reconnecting",
            dedupeKey: "net-drop-a"
        }
    });
    assert.equal(interruptA.status, 200);
    assert.equal(interruptA.json.session.screen_share_status, "INTERRUPTED");
    assert.equal(interruptA.json.session.screen_share_interruptions, 1);

    const reconnectA = await api("/api/live-invigilation/sessions/status", {
        method: "POST",
        token: studentAJwt,
        body: {
            liveSessionId: liveSessionA,
            connectionStatus: "CONNECTED",
            cameraStatus: "ACTIVE",
            screenShareStatus: "ACTIVE",
            connectionQuality: "GOOD",
            dedupeKey: "net-rec-a"
        }
    });
    assert.equal(reconnectA.status, 200);
    assert.equal(reconnectA.json.session.screen_share_status, "ACTIVE");

    // 3. Admin filters, stats, detail, view-audit & unauthorized checks
    const statsRes = await api(`/api/live-invigilation/dashboard/stats?examId=${ids.exam}`, { token: adminJwt });
    assert.equal(statsRes.status, 200);
    assert.equal(statsRes.json.stats.screenSharingActive, 2);

    const activeScreens = await api(`/api/live-invigilation/students?examId=${ids.exam}&screenShareStatus=ACTIVE`, { token: adminJwt });
    assert.equal(activeScreens.status, 200);
    assert.equal(activeScreens.json.total, 2);

    const detailA = await api(`/api/live-invigilation/students/${ids.studentA}?examId=${ids.exam}`, { token: adminJwt });
    assert.equal(detailA.status, 200);
    assert.ok(Array.isArray(detailA.json.student.screenShareHistory));
    assert.ok(detailA.json.student.screenShareHistory.length >= 2);

    // Unauthorized role trying to access admin view audit -> 401/403
    const unauthAudit = await api("/api/live-invigilation/screen-share/view-audit", {
        method: "POST",
        token: studentAJwt,
        body: { liveSessionId: liveSessionA, candidateId: ids.studentA }
    });
    assert.ok(unauthAudit.status === 401 || unauthAudit.status === 403);

    const mismatchAudit = await api("/api/live-invigilation/screen-share/view-audit", {
        method: "POST",
        token: adminJwt,
        body: { liveSessionId: liveSessionA, candidateId: ids.studentB }
    });
    assert.equal(mismatchAudit.status, 400);

    const validAudit = await api("/api/live-invigilation/screen-share/view-audit", {
        method: "POST",
        token: adminJwt,
        body: { liveSessionId: liveSessionA, candidateId: ids.studentA, examId: ids.exam, viewMode: "CAMERA_AND_SCREEN", action: "OPENED" }
    });
    assert.equal(validAudit.status, 200);

    const eventsA = await api(`/api/live-invigilation/students/${ids.studentA}/events?examId=${ids.exam}`, { token: adminJwt });
    assert.ok(eventsA.json.events.some((e) => e.event_type === "ADMIN_VIEWED_SCREEN"));
    assert.ok(eventsA.json.events.some((e) => e.event_type === "SCREEN_SHARE_STARTED"));
    assert.ok(eventsA.json.events.some((e) => e.event_type === "SCREEN_SHARE_INTERRUPTED"));

    // 4. Closing student screen track via Cloudflare SFU stops only screen share, keeping camera ACTIVE
    const closeScreenA = await api("/api/live-invigilation/sfu/tracks/close", {
        method: "PUT",
        token: studentAJwt,
        body: {
            liveSessionId: liveSessionA,
            sessionId: tokenA.json.sessionId,
            kinds: ["screen"],
            force: true,
            stopReason: "student_stopped"
        }
    });
    assert.equal(closeScreenA.status, 200);

    const postWhSessionA = db.db.tables.live_proctoring_sessions.find((s) => s.id === liveSessionA);
    assert.equal(postWhSessionA.screen_share_status, "STOPPED");
    assert.equal(postWhSessionA.camera_status, "ACTIVE");

    // 5. Student B ends exam session while screen share ACTIVE -> leave closes screen share cleanly
    const leaveB = await api("/api/live-invigilation/sessions/leave", {
        method: "POST",
        token: studentBJwt,
        body: { liveSessionId: liveSessionB, dedupeKey: "leave-b-ss" }
    });
    assert.equal(leaveB.status, 200);
    assert.equal(leaveB.json.session.screen_share_status, "STOPPED");
});

test("System check preflight blocks desktop start until screen sharing permission is granted when live invigilation is enabled", async () => {
    process.env.LIVE_INVIGILATION_ENABLED = "true";
    const studentBJwt = issueStudentTokenForTest(ids.studentB, "REG-LIVE-002", "Class 10");
    db.db.tables.system_check_screenshots.push({
        id: crypto.randomUUID(),
        candidate_id: ids.studentB,
        exam_id: ids.exam,
        captured_at: new Date().toISOString()
    });

    const deniedRes = await api("/api/exam/preflight/system-check", {
        method: "POST",
        token: studentBJwt,
        body: { camera: true, microphone: true, fullscreen: true, face: true, screenShareSupported: true, screenShare: false }
    });
    assert.equal(deniedRes.status, 400);
    assert.equal(deniedRes.json.code, "SYSTEM_CHECK_INCOMPLETE");
    assert.ok(deniedRes.json.failed.includes("screenShare"));

    const desktopOk = await api("/api/exam/preflight/system-check", {
        method: "POST",
        token: studentBJwt,
        body: { camera: true, microphone: true, fullscreen: true, face: true, screenShareSupported: true, screenShare: true }
    });
    assert.equal(desktopOk.status, 200);
    assert.equal(desktopOk.json.systemCheckCompleted, true);

    const mobileOk = await api("/api/exam/preflight/system-check", {
        method: "POST",
        token: studentBJwt,
        body: { camera: true, microphone: true, fullscreen: true, face: true, screenShareSupported: false, screenShare: false }
    });
    assert.equal(mobileOk.status, 200);
    assert.equal(mobileOk.json.systemCheckCompleted, true);

    // iOS Safari mobile browser lacks Fullscreen API (`fullscreenSupported: false`): never blocked on preflight even when fullscreen_required is enabled
    const adminJwt = issueAdminJwt();
    if (db.db.tables.exam_settings.length === 0) {
        db.db.tables.exam_settings.push({
            id: 1,
            key: "default",
            fullscreen_required: true
        });
    } else {
        await api("/api/admin/settings", {
            method: "PUT",
            token: adminJwt,
            body: { fullscreenRequired: true }
        });
    }
    const desktopNoFullscreen = await api("/api/exam/preflight/system-check", {
        method: "POST",
        token: studentBJwt,
        body: {
            camera: true,
            microphone: true,
            fullscreen: false,
            fullscreenSupported: true,
            face: true,
            screenShareSupported: true,
            screenShare: true
        }
    });
    assert.equal(desktopNoFullscreen.status, 400);
    assert.ok(desktopNoFullscreen.json.failed.includes("fullscreen"));

    const iosSafariOk = await api("/api/exam/preflight/system-check", {
        method: "POST",
        token: studentBJwt,
        body: {
            camera: true,
            microphone: true,
            fullscreen: false,
            fullscreenSupported: false,
            face: true,
            screenShareSupported: false,
            screenShare: false
        }
    });
    assert.equal(iosSafariOk.status, 200);
    assert.equal(iosSafariOk.json.systemCheckCompleted, true);

    await api("/api/admin/settings", {
        method: "PUT",
        token: adminJwt,
        body: { fullscreenRequired: false }
    });
});

test("Responsive platform metadata, microphone status, capabilities, SFU config, and admin platform filtering work end to end", async () => {
    process.env.LIVE_INVIGILATION_ENABLED = "true";
    const adminJwt = issueAdminJwt();
    const configRes = await api("/api/live-invigilation/config");
    assert.equal(configRes.status, 200);
    assert.equal(configRes.json.sfuProvider, "cloudflare-realtime");
    assert.deepEqual(configRes.json.supportedSfuProviders, ["cloudflare-realtime"]);

    const studentAJwt = issueStudentTokenForTest(ids.studentA, "REG-LIVE-001", "Class 10");
    const studentBJwt = issueStudentTokenForTest(ids.studentB, "REG-LIVE-002", "Class 10");

    // Student A updates status as iOS Safari MOBILE_BROWSER with ACTIVE -> MUTED microphone
    const tokA = await api("/api/live-invigilation/sessions/token", {
        method: "POST",
        token: studentAJwt,
        body: {
            privacyNoticeAccepted: true,
            cameraPermission: "GRANTED",
            microphonePermission: "GRANTED",
            screenSharePermission: "UNAVAILABLE",
            monitoringPlatform: "MOBILE_BROWSER",
            microphoneStatus: "ACTIVE",
            capabilities: {
                getUserMedia: true,
                getDisplayMedia: false,
                visibilityState: true,
                fullscreenEnabled: false,
                secureContext: true
            },
            deviceInfo: { platform: "iPhone", mobile: true, deviceType: "mobile" },
            browserInfo: { name: "Safari", os: "iOS", screenShareSupported: false }
        }
    });
    assert.equal(tokA.status, 200);
    const liveA = tokA.json.liveSessionId;

    await api("/api/live-invigilation/sessions/status", {
        method: "POST",
        token: studentAJwt,
        body: {
            liveSessionId: liveA,
            connectionStatus: "CONNECTED",
            cameraStatus: "ACTIVE",
            microphoneStatus: "MUTED",
            monitoringPlatform: "MOBILE_BROWSER",
            dedupeKey: "mic-mute-a-1"
        }
    });

    // Student B updates status as ANDROID_APP with native MediaProjection support
    const tokB = await api("/api/live-invigilation/sessions/token", {
        method: "POST",
        token: studentBJwt,
        body: {
            privacyNoticeAccepted: true,
            cameraPermission: "GRANTED",
            microphonePermission: "GRANTED",
            screenSharePermission: "GRANTED",
            monitoringPlatform: "ANDROID_APP",
            microphoneStatus: "ACTIVE",
            capabilities: {
                getUserMedia: true,
                getDisplayMedia: false,
                visibilityState: true,
                fullscreenEnabled: true,
                secureContext: true,
                androidMediaProjection: true
            },
            deviceInfo: { platform: "Android", mobile: true, deviceType: "android-app" },
            browserInfo: { name: "GTST-Android-App", os: "Android", screenShareSupported: true }
        }
    });
    assert.equal(tokB.status, 200);

    const mobileRoster = await api("/api/live-invigilation/students?examId=" + ids.exam + "&monitoringPlatform=MOBILE_BROWSER", {
        token: adminJwt
    });
    assert.equal(mobileRoster.status, 200);
    assert.equal(mobileRoster.json.students.length, 1);
    assert.equal(mobileRoster.json.students[0].candidateId, ids.studentA);
    assert.equal(mobileRoster.json.students[0].monitoringPlatform, "MOBILE_BROWSER");
    assert.equal(mobileRoster.json.students[0].microphoneStatus, "MUTED");
    assert.equal(mobileRoster.json.students[0].browserCapabilities.fullscreenEnabled, false);

    const androidRoster = await api("/api/live-invigilation/students?examId=" + ids.exam + "&monitoringPlatform=ANDROID_APP", {
        token: adminJwt
    });
    assert.equal(androidRoster.status, 200);
    assert.equal(androidRoster.json.students.length, 1);
    assert.equal(androidRoster.json.students[0].candidateId, ids.studentB);
    assert.equal(androidRoster.json.students[0].monitoringPlatform, "ANDROID_APP");
    assert.equal(androidRoster.json.students[0].microphoneStatus, "ACTIVE");
    assert.equal(androidRoster.json.students[0].browserCapabilities.androidMediaProjection, true);

    const statsRes = await api("/api/live-invigilation/dashboard/stats?examId=" + ids.exam, {
        token: adminJwt
    });
    assert.equal(statsRes.status, 200);
    assert.equal(statsRes.json.stats.mobileBrowserStudents, 1);
    assert.equal(statsRes.json.stats.androidAppStudents, 1);

    const eventsA = await api("/api/live-invigilation/students/" + ids.studentA + "/events?examId=" + ids.exam, {
        token: adminJwt
    });
    assert.equal(eventsA.status, 200);
    assert.ok(eventsA.json.events.some((ev) => ev.event_type === "MICROPHONE_STATUS_CHANGED"));
});
