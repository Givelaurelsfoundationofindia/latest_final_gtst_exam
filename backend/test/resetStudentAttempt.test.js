const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");

process.env.STUDENT_JWT_SECRET = crypto.randomBytes(32).toString("hex");
process.env.ADMIN_JWT_SECRET = crypto.randomBytes(32).toString("hex");
process.env.NODE_ENV = "test";

const jwt = require("jsonwebtoken");
const { createMemorySupabase } = require("./helpers/memorySupabase");

const adminId = crypto.randomUUID();
const examId = crypto.randomUUID();
const classId = crypto.randomUUID();
const subjectId = crypto.randomUUID();
const questionId = crypto.randomUUID();

const db = createMemorySupabase({
    exams: [{ id: examId, status: "ACTIVE", exam_code: "RESET-MOCK", exam_name: "Reset Mock Exam", seconds_per_question: 60 }],
    classes: [{ id: classId, exam_id: examId, class_name: "Class 6" }],
    subjects: [{ id: subjectId, class_id: classId, subject_key: "math", name: "Math", order_index: 0 }],
    questions: [{ id: questionId, subject_id: subjectId, question_number: 1, text: "What is 2+2?", options: [{ id: "opt1", text: "4", is_correct: true }] }],
    exam_candidates: [],
    exam_sessions: [],
    exam_answers: [],
    exam_attempt_questions: [],
    exam_events: [],
    exam_preflight: [],
    student_presence: [],
    student_login_sessions: [],
    admin_users: [{ id: adminId, is_active: true, role: "admin" }],
    admin_audit_logs: []
});

const registrationDb = createMemorySupabase({ registrations: [] });

for (const [file, client] of [["examSupabase.js", db], ["registrationSupabase.js", registrationDb]]) {
    const filename = path.join(__dirname, "..", "src", "config", file);
    require.cache[filename] = { id: filename, filename, loaded: true, exports: client };
}

const app = require("../src/server");
let server;
let baseUrl;

test.before(async () => {
    await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => new Promise((resolve) => server.close(resolve)));

function makeAdminToken() {
    return jwt.sign({ adminId, email: "admin@test.com", role: "admin" }, process.env.ADMIN_JWT_SECRET);
}

let regSerial = 100;
function createStudent(studentClass = "6") {
    regSerial += 1;
    const candidateId = crypto.randomUUID();
    const regId = `GTST26${regSerial}`;
    const aadhaar = String(500000000000 + regSerial);
    const dob = "2005-01-01";

    registrationDb.db.tables.registrations.push({
        id: crypto.randomUUID(),
        registration_id: regId,
        hall_ticket_number: `HT-${regSerial}`,
        aadhaar_number: aadhaar,
        dob,
        full_name: `Student ${regSerial}`,
        student_class: studentClass,
        payment_status: "SUCCESS"
    });

    return { candidateId, regId, aadhaar, dob, studentClass };
}

async function studentLogin(student) {
    const res = await fetch(`${baseUrl}/api/exam/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ aadhaarNumber: student.aadhaar, dateOfBirth: student.dob })
    });
    const data = await res.json();
    return { status: res.status, ...data };
}

test("Admin can reset student exam attempt so they can start fresh", async () => {
    const student = createStudent("6");
    const loginRes = await studentLogin(student);
    assert.strictEqual(loginRes.success, true);
    const studentToken = loginRes.token;
    const candidateId = jwt.decode(studentToken).candidateId;

    const sessionId = crypto.randomUUID();

    // Student has a SUBMITTED session
    db.db.tables.exam_sessions.push({
        id: sessionId,
        candidate_id: candidateId,
        exam_id: examId,
        status: "SUBMITTED",
        started_at: new Date(Date.now() - 3600000).toISOString(),
        submitted_at: new Date().toISOString(),
        total_score: 25,
        max_score: 30
    });

    db.db.tables.exam_answers.push({
        id: crypto.randomUUID(),
        session_id: sessionId,
        question_id: questionId,
        selected_option_id: "opt1",
        is_correct: true
    });

    const adminToken = makeAdminToken();

    // 1. Verify student gets blocked with "This exam has already been submitted"
    const startResBefore = await fetch(`${baseUrl}/api/exam/session/start`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${studentToken}`,
            "Content-Type": "application/json"
        }
    });
    assert.strictEqual(startResBefore.status, 403);
    const beforeJson = await startResBefore.json();
    assert.strictEqual(beforeJson.status, "SUBMITTED");
    assert.match(beforeJson.message, /already been submitted/i);

    // 2. Admin calls reset endpoint
    const resetRes = await fetch(`${baseUrl}/api/admin/candidates/${candidateId}/reset-exam`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${adminToken}`,
            "Content-Type": "application/json"
        },
        body: JSON.stringify({ reason: "Testing fresh start" })
    });
    assert.strictEqual(resetRes.status, 200);
    const resetJson = await resetRes.json();
    assert.strictEqual(resetJson.success, true);
    assert.strictEqual(resetJson.deletedSessionsCount, 1);

    // 3. Verify records were deleted
    const sessionRemaining = db.db.tables.exam_sessions.filter((s) => s.id === sessionId);
    assert.strictEqual(sessionRemaining.length, 0);

    const answersRemaining = db.db.tables.exam_answers.filter((a) => a.session_id === sessionId);
    assert.strictEqual(answersRemaining.length, 0);

    // 4. Student logs in fresh and completes preflight system check
    const relogin = await studentLogin(student);
    assert.strictEqual(relogin.success, true);
    const reloginCandId = jwt.decode(relogin.token).candidateId;

    if (!db.db.tables.system_check_screenshots) {
        db.db.tables.system_check_screenshots = [];
    }
    db.db.tables.system_check_screenshots.push({
        id: crypto.randomUUID(),
        candidate_id: reloginCandId,
        exam_id: examId,
        captured_at: new Date().toISOString()
    });

    const scRes = await fetch(`${baseUrl}/api/exam/preflight/system-check`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${relogin.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ camera: true, microphone: true, fullscreen: true, face: true, screenShare: true, screenShareSupported: true })
    });
    console.log("system-check res:", scRes.status, await scRes.json());
    const raRes = await fetch(`${baseUrl}/api/exam/preflight/rules-accepted`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${relogin.token}`, "Content-Type": "application/json" }
    });
    console.log("rules-accepted res:", raRes.status, await raRes.json());

    // 5. Student calls startSession again -> IT SUCCEEDS with a fresh session!
    const startResAfter = await fetch(`${baseUrl}/api/exam/session/start`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${relogin.token}`,
            "Content-Type": "application/json"
        }
    });
    const afterJson = await startResAfter.json();
    console.log("startResAfter response:", startResAfter.status, afterJson);
    assert.strictEqual(startResAfter.status, 200);
    assert.strictEqual(afterJson.success, true);
    assert.strictEqual(afterJson.session.status, "IN_PROGRESS");
    assert.notStrictEqual(afterJson.session.id, sessionId);
});

test("Admin can bulk reset exam attempts by studentClass", async () => {
    const s1 = createStudent("6");
    const s2 = createStudent("6");
    const l1 = await studentLogin(s1);
    const l2 = await studentLogin(s2);

    const cand1 = jwt.decode(l1.token).candidateId;
    const cand2 = jwt.decode(l2.token).candidateId;

    const sess1 = crypto.randomUUID();
    const sess2 = crypto.randomUUID();

    db.db.tables.exam_sessions.push(
        { id: sess1, candidate_id: cand1, exam_id: examId, status: "SUBMITTED" },
        { id: sess2, candidate_id: cand2, exam_id: examId, status: "SUBMITTED" }
    );

    const adminToken = makeAdminToken();
    const bulkRes = await fetch(`${baseUrl}/api/admin/candidates/bulk-reset-exam`, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${adminToken}`,
            "Content-Type": "application/json"
        },
        body: JSON.stringify({ studentClass: "6", reason: "Bulk reset Class 6" })
    });

    assert.strictEqual(bulkRes.status, 200);
    const bulkJson = await bulkRes.json();
    assert.strictEqual(bulkJson.success, true);
    assert.strictEqual(bulkJson.resetCount >= 2, true);

    const remainingSessions = db.db.tables.exam_sessions.filter((s) => s.id === sess1 || s.id === sess2);
    assert.strictEqual(remainingSessions.length, 0);
});
