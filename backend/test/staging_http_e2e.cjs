/**
 * Phase 1: Isolated Staging HTTP End-to-End API Verification
 * Validates real HTTP API requests against an isolated staging Express instance
 * running with an in-memory staging database.
 * ZERO connection to production RDS or Supabase.
 */

const path = require("node:path");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");

process.env.STUDENT_JWT_SECRET = "staging-phase1-student-secret-0123456789abcdef";
process.env.ADMIN_JWT_SECRET = "staging-phase1-admin-secret-0123456789abcdef";
process.env.STUDENT_JWT_EXPIRES_IN = "4h";
process.env.NODE_ENV = "test";
process.env.PORT = "0";

const { createMemorySupabase } = require("./helpers/memorySupabase");

const adminId = crypto.randomUUID();
const examId = crypto.randomUUID();
const questionId = crypto.randomUUID();
const candidateId = crypto.randomUUID();

const testAadhaar = "999988887777";
const testDobDdMmYyyy = "11-07-2015";
const testDobIso = "2015-07-11";
const regId = "GTST26100999";

const stagingDb = createMemorySupabase({
    exams: [{ id: examId, exam_name: "Staging Test Exam", is_active: true, status: "ACTIVE" }],
    questions: [{ id: questionId, exam_id: examId, question_text: "What is 2+2?", options: ["2", "3", "4", "5"], correct_option: "C", status: "ACTIVE" }],
    exam_candidates: [],
    exam_sessions: [],
    exam_answers: [],
    student_login_sessions: [],
    student_presence: [],
    admin_users: [{ id: adminId, is_active: true, role: "admin", username: "stagingadmin" }]
});

const registrationDb = createMemorySupabase({
    registrations: [{
        id: crypto.randomUUID(),
        registration_id: regId,
        hall_ticket_number: "HT99999",
        full_name: "Staging Test Student",
        student_class: "6th",
        payment_status: "SUCCESS",
        aadhaar_number: testAadhaar,
        date_of_birth: testDobIso,
        dob: testDobIso
    }]
});

// Cache inject mocks for both examSupabase and registrationSupabase
const examSupabaseFile = path.resolve(__dirname, "../src/config/examSupabase.js");
require.cache[examSupabaseFile] = { id: examSupabaseFile, filename: examSupabaseFile, loaded: true, exports: stagingDb };

const regSupabaseFile = path.resolve(__dirname, "../src/config/registrationSupabase.js");
require.cache[regSupabaseFile] = { id: regSupabaseFile, filename: regSupabaseFile, loaded: true, exports: registrationDb };

// Also intercept DualDatabaseService primary/secondary
const { DualDatabaseClient, getDualDatabaseClient } = require("../src/database/DualDatabaseService");
const dualInstance = getDualDatabaseClient();
dualInstance.primary = stagingDb;
dualInstance.secondary = stagingDb;

const express = require("express");
const app = express();
app.use(express.json());

const authRoutes = require("../src/routes/auth.routes");
const examRoutes = require("../src/routes/exam.routes");
const answerRoutes = require("../src/routes/answer.routes");
const adminRoutes = require("../src/routes/admin.routes");

app.use("/api/exam/auth", authRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/exam", examRoutes);
app.use("/api/exam", answerRoutes);
app.use("/api/admin", adminRoutes);

async function runHttpE2e() {
    console.log("=================================================================");
    console.log("PHASE 1: STAGING HTTP API REQUEST & RESPONSE EVIDENCE");
    console.log("=================================================================\n");

    const server = await new Promise((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    console.log(`Staging server running on ${baseUrl} (zero production DB connection)\n`);

    const evidenceLog = [];

    async function apiRequest(method, endpoint, body = null, token = null) {
        const url = `${baseUrl}${endpoint}`;
        const headers = { "Content-Type": "application/json" };
        if (token) headers["Authorization"] = `Bearer ${token}`;

        const reqEvidence = {
            method,
            endpoint,
            headers: token ? { Authorization: `Bearer ${token.slice(0, 16)}...` } : {},
            body
        };

        const response = await fetch(url, {
            method,
            headers,
            body: body ? JSON.stringify(body) : undefined
        });

        const status = response.status;
        let resBody;
        try {
            resBody = await response.json();
        } catch {
            resBody = null;
        }

        const logItem = {
            request: reqEvidence,
            response: {
                status,
                body: resBody
            }
        };
        evidenceLog.push(logItem);

        console.log(`>>> ${method} ${endpoint}`);
        if (body) console.log(`    Request Body: ${JSON.stringify(body)}`);
        console.log(`<<< HTTP Status: ${status}`);
        console.log(`    Response Body: ${JSON.stringify(resBody)}\n`);

        return { status, body: resBody };
    }

    let issuedStudentToken = null;
    let initialLoginSessionId = null;
    let studentSessionId = null;

    // SCENARIO 1: New Student Login with DD-MM-YYYY format
    console.log("--- SCENARIO 1: New Student Login with DD-MM-YYYY and null recoveryPayload ---");
    const loginRes = await apiRequest("POST", "/api/exam/auth/login", {
        aadhaarNumber: testAadhaar,
        dateOfBirth: testDobDdMmYyyy // Testing DD-MM-YYYY auto-normalization
    });
    assert.equal(loginRes.status, 200, "New student login must return 200 OK");
    assert.ok(loginRes.body.token, "Response must include JWT token");
    assert.equal(loginRes.body.student.registrationId, regId);
    issuedStudentToken = loginRes.body.token;

    const decodedToken = jwt.decode(issuedStudentToken);
    initialLoginSessionId = decodedToken.loginSessionId;
    assert.ok(initialLoginSessionId, "loginSessionId must be present in token");

    // SCENARIO 2: Invalid Login (Bad Aadhaar length / Bad date)
    console.log("--- SCENARIO 2: Input Validation (Invalid Aadhaar / DOB) ---");
    const badAadhaarRes = await apiRequest("POST", "/api/exam/auth/login", {
        aadhaarNumber: "12345", // too short
        dateOfBirth: testDobDdMmYyyy
    });
    assert.equal(badAadhaarRes.status, 400, "Invalid Aadhaar length must return 400");
    assert.equal(badAadhaarRes.body.success, false);

    // SCENARIO 3: Existing Student Session Recovery (sending issued token)
    console.log("--- SCENARIO 3: Session Recovery with Issued Token ---");
    const recoverRes = await apiRequest("POST", "/api/exam/auth/login", {
        aadhaarNumber: testAadhaar,
        dateOfBirth: testDobDdMmYyyy
    }, issuedStudentToken);
    assert.equal(recoverRes.status, 200, "Session recovery must succeed with 200 OK");
    const decodedRecovered = jwt.decode(recoverRes.body.token);
    assert.equal(decodedRecovered.loginSessionId, initialLoginSessionId, "Must preserve existing loginSessionId on recovery");

    // SCENARIO 4: Student Heartbeat with Valid Token
    console.log("--- SCENARIO 4: Session Heartbeat with Active Lease ---");
    const heartbeatRes = await apiRequest("POST", "/api/exam/auth/heartbeat", null, issuedStudentToken);
    assert.equal(heartbeatRes.status, 200, "Heartbeat must return 200 OK");
    assert.equal(heartbeatRes.body.success, true);

    // SCENARIO 5: Expired Token Rejection
    console.log("--- SCENARIO 5: Heartbeat with Expired Token ---");
    const expiredToken = jwt.sign(
        { candidateId: decodedToken.candidateId, registrationId: regId, loginSessionId: initialLoginSessionId, typ: "student" },
        process.env.STUDENT_JWT_SECRET,
        { algorithm: "HS256", expiresIn: "-10s" }
    );
    const expiredRes = await apiRequest("POST", "/api/exam/auth/heartbeat", null, expiredToken);
    assert.equal(expiredRes.status, 401, "Expired token must be rejected with 401");

    // SCENARIO 6: Answer Submission & Duplicate Prevention
    console.log("--- SCENARIO 6: Answer Submission & Duplicate Prevention (Idempotency) ---");
    // Create an active exam session for this candidate in stagingDb
    studentSessionId = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    stagingDb.db.tables.exam_sessions.push({
        id: studentSessionId,
        candidate_id: decodedToken.candidateId,
        exam_id: examId,
        status: "IN_PROGRESS",
        started_at: nowIso,
        sequence_initialized_at: nowIso,
        current_position: 0,
        seconds_per_question: 60,
        question_started_at: nowIso,
        deadline_at: new Date(Date.now() + 3600000).toISOString()
    });

    stagingDb.db.tables.exam_attempt_questions = [{
        session_id: studentSessionId,
        question_id: questionId,
        position: 0,
        marks: 1,
        correct_option: "C"
    }];

    const clientMutationId = crypto.randomUUID();
    const answerSubmissionBody = {
        sessionId: studentSessionId,
        questionId: questionId,
        selectedOption: "C",
        clientMutationId: clientMutationId,
        timeSpentSeconds: 22
    };

    // First submission
    const firstAnsRes = await apiRequest("POST", "/api/exam/answers", answerSubmissionBody, issuedStudentToken);
    assert.equal(firstAnsRes.status, 200, "First answer submission must succeed with 200 OK");

    // Duplicate submission (identical clientMutationId retry)
    const duplicateAnsRes = await apiRequest("POST", "/api/exam/answers", answerSubmissionBody, issuedStudentToken);
    assert.equal(duplicateAnsRes.status, 200, "Duplicate submission retry must return 200 OK");

    // Verify exactly 1 answer row in staging DB
    const matchingAnswers = stagingDb.db.tables.exam_answers.filter(
        a => a.session_id === studentSessionId && a.question_id === questionId
    );
    console.log(`    Database check: ${matchingAnswers.length} record(s) found for question ${questionId}`);
    assert.equal(matchingAnswers.length, 1, "Duplicate answer submission must NOT create duplicate rows");

    // SCENARIO 7: Admin Monitoring Session Listing
    console.log("--- SCENARIO 7: Admin Monitoring Read Aggregation ---");
    const adminToken = jwt.sign(
        { adminId, role: "admin", typ: "admin" },
        process.env.ADMIN_JWT_SECRET,
        { expiresIn: "1h" }
    );
    const adminSessionsRes = await apiRequest("GET", "/api/admin/sessions", null, adminToken);
    assert.equal(adminSessionsRes.status, 200, "Admin sessions list must return 200 OK");
    assert.ok(adminSessionsRes.body.sessions.length >= 1, "Admin must see student sessions");
    const foundSession = adminSessionsRes.body.sessions.find(s => s.id === studentSessionId);
    assert.ok(foundSession, "Admin sessions must include staging candidate session");

    server.close();
    console.log("=================================================================");
    console.log("ALL 7 STAGING HTTP E2E SCENARIOS PASSED WITH FULL EVIDENCE!");
    console.log("=================================================================\n");

    return evidenceLog;
}

runHttpE2e().catch(err => {
    console.error("FATAL HTTP E2E Test Error:", err);
    process.exit(1);
});
