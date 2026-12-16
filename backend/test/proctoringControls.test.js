process.env.STUDENT_JWT_SECRET = process.env.STUDENT_JWT_SECRET || "test-student-jwt-secret-0123456789abcdef";
process.env.ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET || "test-admin-jwt-secret-0123456789abcdef";
process.env.NODE_ENV = "test";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const jwt = require("jsonwebtoken");
const { io: ioClient } = require("../../node_modules/socket.io-client");
const { createMemorySupabase } = require("./helpers/memorySupabase");

const ids = {
    exam: crypto.randomUUID(),
    cls: crypto.randomUUID(),
    subject: crypto.randomUUID(),
    question1: crypto.randomUUID(),
    question2: crypto.randomUUID(),
    admin: crypto.randomUUID(),
    studentA: crypto.randomUUID(),
    studentB: crypto.randomUUID(),
    sessionA: crypto.randomUUID(),
    sessionB: crypto.randomUUID()
};

const nowIso = new Date().toISOString();
const futureDeadline = new Date(Date.now() + 600_000).toISOString();

const db = createMemorySupabase({
    exams: [
        {
            id: ids.exam,
            exam_code: "GTST-PHASEB-2026",
            exam_name: "GTST Phase B Proctoring Test",
            status: "ACTIVE",
            seconds_per_question: 60,
            created_at: nowIso
        }
    ],
    classes: [{ id: ids.cls, exam_id: ids.exam, class_name: "Class 10", display_order: 1 }],
    subjects: [{ id: ids.subject, class_id: ids.cls, subject_key: "maths", subject_name: "Maths", display_order: 1 }],
    questions: [
        {
            id: ids.question1,
            subject_id: ids.subject,
            question_number: 1,
            question_text: "2 + 2 = ?",
            option_a: "3",
            option_b: "4",
            option_c: "5",
            option_d: "6",
            correct_option: "B",
            marks: 2,
            status: "ACTIVE"
        },
        {
            id: ids.question2,
            subject_id: ids.subject,
            question_number: 2,
            question_text: "5 + 5 = ?",
            option_a: "8",
            option_b: "10",
            option_c: "12",
            option_d: "14",
            correct_option: "B",
            marks: 2,
            status: "ACTIVE"
        }
    ],
    admin_users: [
        {
            id: ids.admin,
            name: "Proctor One",
            email: "proctor1@gtst.test",
            password_hash: "unused",
            role: "admin",
            is_active: true
        }
    ],
    exam_candidates: [
        { id: ids.studentA, registration_id: "REG-PB-01", full_name: "Aarav Kumar", student_class: "10", created_at: nowIso },
        { id: ids.studentB, registration_id: "REG-PB-02", full_name: "Meera Rao", student_class: "10", created_at: nowIso }
    ],
    exam_sessions: [
        {
            id: ids.sessionA,
            candidate_id: ids.studentA,
            exam_id: ids.exam,
            class_id: ids.cls,
            status: "IN_PROGRESS",
            sequence_initialized_at: nowIso,
            current_position: 0,
            current_subject_index: 0,
            current_question_index: 0,
            total_questions: 2,
            seconds_per_question: 60,
            started_at: nowIso,
            question_started_at: nowIso,
            deadline_at: futureDeadline,
            last_activity_at: nowIso,
            proctoring_warning_count: 0,
            risk_score: 0,
            risk_level: "LOW"
        },
        {
            id: ids.sessionB,
            candidate_id: ids.studentB,
            exam_id: ids.exam,
            class_id: ids.cls,
            status: "IN_PROGRESS",
            sequence_initialized_at: nowIso,
            current_position: 0,
            current_subject_index: 0,
            current_question_index: 0,
            total_questions: 2,
            seconds_per_question: 60,
            started_at: nowIso,
            question_started_at: nowIso,
            deadline_at: futureDeadline,
            last_activity_at: nowIso,
            proctoring_warning_count: 0,
            risk_score: 0,
            risk_level: "LOW"
        }
    ],
    exam_attempt_questions: [
        {
            session_id: ids.sessionA,
            position: 0,
            question_id: ids.question1,
            subject_id: ids.subject,
            subject_index: 0,
            question_index: 0,
            subject_key: "maths",
            subject_name: "Maths",
            question_number: 1,
            question_text: "2 + 2 = ?",
            option_a: "3",
            option_b: "4",
            option_c: "5",
            option_d: "6",
            correct_option: "B",
            marks: 2
        },
        {
            session_id: ids.sessionA,
            position: 1,
            question_id: ids.question2,
            subject_id: ids.subject,
            subject_index: 0,
            question_index: 1,
            subject_key: "maths",
            subject_name: "Maths",
            question_number: 2,
            question_text: "5 + 5 = ?",
            option_a: "8",
            option_b: "10",
            option_c: "12",
            option_d: "14",
            correct_option: "B",
            marks: 2
        },
        {
            session_id: ids.sessionB,
            position: 0,
            question_id: ids.question1,
            subject_id: ids.subject,
            subject_index: 0,
            question_index: 0,
            subject_key: "maths",
            subject_name: "Maths",
            question_number: 1,
            question_text: "2 + 2 = ?",
            option_a: "3",
            option_b: "4",
            option_c: "5",
            option_d: "6",
            correct_option: "B",
            marks: 2
        }
    ],
    exam_answers: [],
    exam_events: [],
    exam_settings: [{ id: 1, key: "default", proctoring_enabled: true, tab_switch_monitoring_enabled: true, fullscreen_required: true, camera_required: true, network_monitoring_enabled: true }],
    student_login_sessions: [],
    student_presence: [],
    system_check_screenshots: [],
    admin_audit_logs: [],
    proctoring_policies: [],
    proctoring_alerts: [],
    proctoring_actions: [],
    proctoring_evidence: []
});

const regDb = createMemorySupabase({
    registrations: [
        { id: crypto.randomUUID(), registration_id: "REG-PB-01", student_class: "10", payment_status: "SUCCESS" },
        { id: crypto.randomUUID(), registration_id: "REG-PB-02", student_class: "10", payment_status: "SUCCESS" }
    ]
});

for (const [file, client] of [["examSupabase.js", db], ["registrationSupabase.js", regDb]]) {
    const filename = require.resolve(`../src/config/${file}`);
    require.cache[filename] = { id: filename, filename, loaded: true, exports: client };
}

const app = require("../src/server");
const { initSocketServer, closeSocketServer } = require("../src/realtime/socketServer");

let httpServer;
let baseUrl;

function mintStudentToken(candidateId, registrationId, classStr = "10") {
    const leaseId = crypto.randomUUID();
    db.db.tables.student_login_sessions = db.db.tables.student_login_sessions.filter((l) => l.candidate_id !== candidateId);
    db.db.tables.student_login_sessions.push({
        candidate_id: candidateId,
        login_session_id: leaseId,
        created_at: nowIso,
        last_seen_at: nowIso,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
        token_expires_at: new Date(Date.now() + 3_600_000).toISOString()
    });
    return jwt.sign({ candidateId, registrationId, studentClass: classStr, loginSessionId: leaseId, typ: "student" }, process.env.STUDENT_JWT_SECRET, { expiresIn: "1h" });
}

function mintAdminToken() {
    return jwt.sign({ adminId: ids.admin, email: "proctor1@gtst.test", typ: "admin", role: "admin" }, process.env.ADMIN_JWT_SECRET, { expiresIn: "1h" });
}

async function api(route, { method = "GET", token = null, body = undefined } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${baseUrl}${route}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.status, json };
}

test.before(async () => {
    httpServer = http.createServer(app);
    initSocketServer(httpServer, { corsOrigin: (_o, cb) => cb(null, true) });
    await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
});

test.after(async () => {
    await closeSocketServer().catch(() => {});
    if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
});

test("Security events and server-side risk scoring accumulate alerts safely without single-event disqualification", async () => {
    const studentToken = mintStudentToken(ids.studentA, "REG-PB-01");
    const adminToken = mintAdminToken();

    // Informational events do not increment proctoring_warning_count
    const vis = await api("/api/exam/proctoring/event", {
        method: "POST",
        token: studentToken,
        body: { sessionId: ids.sessionA, eventType: "TAB_VISIBLE", eventMessage: "Returned" }
    });
    assert.equal(vis.status, 200);
    assert.equal(vis.json.violation, false);

    // Reject client-supplied risk weight tampering; policy enforces weight bounds <= 50
    const badPolicy = await api("/api/admin/proctoring/policies", {
        method: "PUT",
        token: adminToken,
        body: { examId: ids.exam, eventWeights: { TAB_HIDDEN: 99 }, warnThreshold: 30, highRiskThreshold: 60, criticalThreshold: 100 }
    });
    assert.equal(badPolicy.status, 400);

    // Multiple weighted events reach HIGH risk cleanly and trigger alerts
    for (let i = 0; i < 6; i++) {
        const res = await api("/api/exam/proctoring/event", {
            method: "POST",
            token: studentToken,
            body: {
                sessionId: ids.sessionA,
                eventType: i % 2 === 0 ? "TAB_HIDDEN" : "FULLSCREEN_EXIT",
                eventMessage: `Security step ${i}`,
                clientEventId: crypto.randomUUID(),
                occurredAt: new Date().toISOString(),
                riskScore: 999 // must be ignored server-side
            }
        });
        assert.equal(res.status, 200);
        assert.equal(res.json.blocked, false);
    }

    const sessionRow = db.db.tables.exam_sessions.find((s) => s.id === ids.sessionA);
    assert.equal(sessionRow.status, "IN_PROGRESS");
    assert.equal(sessionRow.risk_score, 66);
    assert.equal(sessionRow.risk_level, "HIGH");

    const alertsRes = await api(`/api/admin/proctoring/alerts?examId=${ids.exam}`, { token: adminToken });
    assert.equal(alertsRes.status, 200);
    assert.ok(alertsRes.json.alerts.some((a) => a.candidate_id === ids.studentA && a.severity === "HIGH"));
});

test("Admin Warn, Pause, Resume (timer shift), Force-Submit & Terminate enforce RBAC, DB locks, and audit logs", async () => {
    const studentToken = mintStudentToken(ids.studentA, "REG-PB-01");
    const studentBToken = mintStudentToken(ids.studentB, "REG-PB-02");
    const adminToken = mintAdminToken();

    // Student cannot invoke admin interventions, alerts, or policies
    assert.ok([401, 403].includes((await api(`/api/admin/proctoring/sessions/${ids.sessionA}/pause`, { method: "POST", token: studentToken, body: { reason: "bypass" } })).status));
    assert.ok([401, 403].includes((await api(`/api/admin/proctoring/alerts?examId=${ids.exam}`, { token: studentToken })).status));
    assert.ok([401, 403].includes((await api("/api/admin/proctoring/policies", { method: "PUT", token: studentToken, body: {} })).status));

    // Pause requires non-empty reason
    assert.equal((await api(`/api/admin/proctoring/sessions/${ids.sessionA}/pause`, { method: "POST", token: adminToken, body: { reason: "" } })).status, 400);

    // Warn student -> updates control-state
    const warnRes = await api(`/api/admin/proctoring/sessions/${ids.sessionA}/warn`, {
        method: "POST",
        token: adminToken,
        body: { message: "Please center your webcam face view" }
    });
    assert.equal(warnRes.status, 201);

    // Pause student session
    const pauseRes = await api(`/api/admin/proctoring/sessions/${ids.sessionA}/pause`, {
        method: "POST",
        token: adminToken,
        body: { reason: "Identity verification interruption" }
    });
    assert.equal(pauseRes.status, 200);
    assert.equal(pauseRes.json.session.status, "PAUSED");

    // While PAUSED: answer save, draft save, current-question & submit all rejected cleanly (403 EXAM_PAUSED)
    const draftBlocked = await api("/api/exam/answers/draft", {
        method: "POST",
        token: studentToken,
        body: { sessionId: ids.sessionA, questionId: ids.question1, selectedOption: "B" }
    });
    assert.equal(draftBlocked.status, 403);
    assert.equal(draftBlocked.json.code, "EXAM_PAUSED");

    const qBlocked = await api("/api/exam/current-question", { token: studentToken });
    assert.equal(qBlocked.status, 403);
    assert.equal(qBlocked.json.code, "EXAM_PAUSED");

    const submitBlocked = await api("/api/exam/session/submit", {
        method: "POST",
        token: studentToken,
        body: { sessionId: ids.sessionA }
    });
    assert.equal(submitBlocked.status, 403);

    const ctrlPaused = await api("/api/exam/session/control-state", { token: studentToken });
    assert.equal(ctrlPaused.status, 200);
    assert.equal(ctrlPaused.json.status, "PAUSED");
    assert.equal(ctrlPaused.json.latestWarning.message, "Please center your webcam face view");

    // Resume student session -> shifts timer & allows draft save
    const resumeRes = await api(`/api/admin/proctoring/sessions/${ids.sessionA}/resume`, {
        method: "POST",
        token: adminToken,
        body: { reason: "ID confirmed" }
    });
    assert.equal(resumeRes.status, 200);
    assert.equal(resumeRes.json.session.status, "IN_PROGRESS");

    const draftAllowed = await api("/api/exam/answers/draft", {
        method: "POST",
        token: studentToken,
        body: { sessionId: ids.sessionA, questionId: ids.question1, selectedOption: "B" }
    });
    assert.equal(draftAllowed.status, 200);

    // Force-submit scores saved answers into SUBMITTED
    const forceRes = await api(`/api/admin/proctoring/sessions/${ids.sessionA}/force-submit`, {
        method: "POST",
        token: adminToken,
        body: { reason: "Scheduled exam hall closing" }
    });
    assert.equal(forceRes.status, 200);
    assert.equal(forceRes.json.session.status, "SUBMITTED");
    assert.equal(forceRes.json.session.total_score, 2);

    // Terminate student B permanently
    assert.equal((await api(`/api/admin/proctoring/sessions/${ids.sessionB}/terminate`, { method: "POST", token: adminToken, body: { reason: "x" } })).status, 400);
    const termRes = await api(`/api/admin/proctoring/sessions/${ids.sessionB}/terminate`, {
        method: "POST",
        token: adminToken,
        body: { reason: "Repeated external assistance confirmed" }
    });
    assert.equal(termRes.status, 200);
    assert.equal(termRes.json.session.status, "TERMINATED");

    const postTermSave = await api("/api/exam/answers/draft", {
        method: "POST",
        token: studentBToken,
        body: { sessionId: ids.sessionB, questionId: ids.question1, selectedOption: "B" }
    });
    assert.equal(postTermSave.status, 403);
    assert.equal(postTermSave.json.code, "EXAM_TERMINATED");

    // Immutable action history + audit logs populated
    const actionsRes = await api(`/api/admin/proctoring/actions?examId=${ids.exam}`, { token: adminToken });
    assert.equal(actionsRes.status, 200);
    const types = new Set(actionsRes.json.actions.map((a) => a.action_type));
    assert.ok(types.has("WARN") && types.has("PAUSE") && types.has("RESUME") && types.has("FORCE_SUBMIT") && types.has("TERMINATE"));
    assert.ok(db.db.tables.admin_audit_logs.length >= 5);
});

test("Real-time Socket.IO authenticates JWTs, isolates admin rooms, detects duplicate tabs, and pushes live warnings", async () => {
    const candC = crypto.randomUUID();
    const sessC = crypto.randomUUID();
    db.db.tables.exam_candidates.push({ id: candC, registration_id: "REG-PB-03", full_name: "Socket Tester", student_class: "10", created_at: nowIso });
    db.db.tables.exam_sessions.push({
        id: sessC, candidate_id: candC, exam_id: ids.exam, class_id: ids.cls,
        status: "IN_PROGRESS", sequence_initialized_at: nowIso, current_position: 0, total_questions: 2,
        seconds_per_question: 60, started_at: nowIso, question_started_at: nowIso, deadline_at: futureDeadline,
        proctoring_warning_count: 0, risk_score: 0, risk_level: "LOW"
    });

    const studentToken = mintStudentToken(candC, "REG-PB-03");
    const adminToken = mintAdminToken();

    // Invalid token refused
    const badSock = ioClient(`${baseUrl}/proctoring`, { path: "/socket.io", auth: { token: "invalid.jwt.value" }, transports: ["websocket"], reconnection: false });
    const badErr = await new Promise((resolve) => {
        badSock.on("connect_error", (err) => resolve(err));
        setTimeout(() => resolve(null), 3000);
    });
    badSock.disconnect();
    assert.ok(badErr, "unauthenticated socket must fail auth handshake");

    const adminSock = ioClient(`${baseUrl}/proctoring`, { path: "/socket.io", auth: { token: adminToken, role: "admin" }, transports: ["websocket"], reconnection: false });
    const studTab1 = ioClient(`${baseUrl}/proctoring`, { path: "/socket.io", auth: { token: studentToken, role: "student", tabId: "tab-1" }, transports: ["websocket"], reconnection: false, autoConnect: false });
    const studTab2 = ioClient(`${baseUrl}/proctoring`, { path: "/socket.io", auth: { token: studentToken, role: "student", tabId: "tab-2" }, transports: ["websocket"], reconnection: false, autoConnect: false });

    try {
        await new Promise((resolve, reject) => {
            adminSock.on("connect", resolve);
            adminSock.on("connect_error", reject);
        });
        const watchAck = await new Promise((resolve) => adminSock.emit("admin:watch_exam", { examId: ids.exam }, resolve));
        assert.equal(watchAck.ok, true);

        await new Promise((resolve, reject) => {
            studTab1.on("connect", resolve);
            studTab1.on("connect_error", reject);
            studTab1.connect();
        });

        // Student cannot invoke admin:watch_exam
        const spoofAck = await new Promise((resolve) => studTab1.emit("admin:watch_exam", { examId: ids.exam }, resolve));
        assert.equal(spoofAck.ok, false);

        // Concurrent second tab triggers exam:session_conflict on tab 1 and proctoring:multiple_session on admin
        const conflictPromise = new Promise((resolve) => studTab1.once("exam:session_conflict", resolve));
        const adminConflictPromise = new Promise((resolve) => adminSock.once("proctoring:multiple_session", resolve));

        await new Promise((resolve, reject) => {
            studTab2.on("connect", resolve);
            studTab2.on("connect_error", reject);
            studTab2.connect();
        });

        const [conflictEv, adminMultiEv] = await Promise.all([conflictPromise, adminConflictPromise]);
        assert.equal(conflictEv.candidateId, candC);
        assert.equal(adminMultiEv.candidateId, candC);

        // Admin issues real-time warning -> delivered over Socket.IO to student
        const warnReceived = new Promise((resolve) => studTab1.once("exam:warn", resolve));
        await api(`/api/admin/proctoring/sessions/${sessC}/warn`, {
            method: "POST",
            token: adminToken,
            body: { message: "Close secondary browser tab now" }
        });
        const delivered = await warnReceived;
        assert.equal(delivered.message, "Close secondary browser tab now");
    } finally {
        studTab1.disconnect();
        studTab2.disconnect();
        adminSock.disconnect();
    }
});

test("Concurrent burst of 100 proctoring events computes deterministic risk without errors", async () => {
    const candD = crypto.randomUUID();
    const sessD = crypto.randomUUID();
    db.db.tables.exam_candidates.push({ id: candD, registration_id: "REG-PB-04", full_name: "Burst Load", student_class: "10", created_at: nowIso });
    db.db.tables.exam_sessions.push({
        id: sessD, candidate_id: candD, exam_id: ids.exam, class_id: ids.cls,
        status: "IN_PROGRESS", sequence_initialized_at: nowIso, current_position: 0, total_questions: 2,
        seconds_per_question: 60, started_at: nowIso, question_started_at: nowIso, deadline_at: futureDeadline,
        proctoring_warning_count: 0, risk_score: 0, risk_level: "LOW"
    });

    const riskService = require("../src/services/riskScoring.service");
    const t0 = Date.now();
    // Seed 100 distinct events directly to measure deterministic parallel scoring throughput cleanly without express rate limiter
    for (let i = 0; i < 100; i++) {
        db.db.tables.exam_events.push({
            id: crypto.randomUUID(),
            session_id: sessD,
            event_type: "COPY_ATTEMPT",
            is_violation: false,
            created_at: nowIso
        });
    }
    const results = await Promise.all(
        Array.from({ length: 25 }, () =>
            riskService.evaluateSessionRisk({
                sessionId: sessD,
                examId: ids.exam,
                candidateId: candD,
                eventType: "COPY_ATTEMPT"
            })
        )
    );
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 3000, `Expected <3s scoring burst, took ${elapsedMs}ms`);
    assert.equal(results[results.length - 1].riskScore, 500);
    assert.equal(results[results.length - 1].riskLevel, "CRITICAL");
});
