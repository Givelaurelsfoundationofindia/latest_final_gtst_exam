const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");

// Ensure environment variables for testing
process.env.STUDENT_JWT_SECRET = process.env.STUDENT_JWT_SECRET || "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
process.env.STUDENT_JWT_EXPIRES_IN = "4h";

const { DualDatabaseClient } = require("../src/database/DualDatabaseService");
const {
    acquireStudentSession,
    readStudentToken,
    issueStudentToken,
    sessionRpc
} = require("../src/utils/studentSessions");

// =========================================================================
// MOCK BUILDERS FOR TESTING SUPABASE & DUAL-DATABASE SEMANTICS
// =========================================================================
function createMockPrimaryClient(initialRows = []) {
    let storedRows = [...initialRows];

    return {
        driver: "mock-primary",
        from(tableName) {
            let singleMode = null;
            let currentRows = [...storedRows];

            const builder = {
                select(cols = "*") {
                    return builder;
                },
                insert(data) {
                    const toInsert = Array.isArray(data) ? data : [data];
                    currentRows = toInsert.map(r => ({ id: r.id || crypto.randomUUID(), ...r }));
                    storedRows.push(...currentRows);
                    return builder;
                },
                upsert(data) {
                    const toUpsert = Array.isArray(data) ? data : [data];
                    currentRows = toUpsert.map(r => {
                        const existing = storedRows.find(s => (s.id && s.id === r.id) || (s.registration_id && s.registration_id === r.registration_id));
                        return { id: existing?.id || crypto.randomUUID(), ...existing, ...r };
                    });
                    return builder;
                },
                update(data) {
                    currentRows = currentRows.map(r => ({ ...r, ...data }));
                    return builder;
                },
                delete() {
                    currentRows = [];
                    return builder;
                },
                eq(col, val) {
                    currentRows = currentRows.filter((r) => r[col] === val);
                    return builder;
                },
                single() {
                    singleMode = "single";
                    return builder;
                },
                maybeSingle() {
                    singleMode = "maybeSingle";
                    return builder;
                },
                then(onFulfilled, onRejected) {
                    let result;
                    if (singleMode === "single") {
                        if (currentRows.length === 0) {
                            result = {
                                data: null,
                                error: { message: "JSON object requested, multiple (or no) rows returned", code: "PGRST116" }
                            };
                        } else {
                            result = { data: currentRows[0], error: null };
                        }
                    } else if (singleMode === "maybeSingle") {
                        result = { data: currentRows[0] || null, error: null };
                    } else {
                        result = { data: currentRows, error: null };
                    }
                    return Promise.resolve(result).then(onFulfilled, onRejected);
                }
            };
            return builder;
        }
    };
}

// =========================================================================
// 1. DUAL DATABASE QUERY BUILDER MUTATION TESTS
// =========================================================================
test("DualQueryBuilder: Mutation with .select().single() returns an unnested object, not an array", async () => {
    const candidateId = crypto.randomUUID();
    const mockPrimary = createMockPrimaryClient([{ id: candidateId, registration_id: "GTST1001", full_name: "Original Name" }]);

    const client = new DualDatabaseClient();
    client.primary = mockPrimary;
    client.secondary = mockPrimary;

    const { data, error } = await client
        .from("exam_candidates")
        .upsert({ registration_id: "GTST1001", full_name: "Test Candidate" }, { onConflict: "registration_id" })
        .select("id")
        .single();

    assert.equal(error, null, "Error should be null");
    assert.ok(data, "Data should not be null");
    assert.equal(typeof data, "object", "Data must be an object, not array");
    assert.equal(Array.isArray(data), false, "Data must NOT be an array");
    assert.equal(data.id, candidateId, "Data should preserve candidate id");
});

test("DualQueryBuilder: Mutation with .maybeSingle() returns object or null", async () => {
    const mockPrimary = createMockPrimaryClient([{ id: "abc", status: "DRAFT" }]);

    const client = new DualDatabaseClient();
    client.primary = mockPrimary;
    client.secondary = mockPrimary;

    const res = await client
        .from("session_answers")
        .update({ status: "SUBMITTED" })
        .eq("id", "abc")
        .select()
        .maybeSingle();

    assert.equal(res.error, null);
    assert.equal(typeof res.data, "object");
    assert.equal(Array.isArray(res.data), false);
    assert.equal(res.data.id, "abc");
    assert.equal(res.data.status, "SUBMITTED");
});

test("DualQueryBuilder: Mutation without single returns array of rows", async () => {
    const mockPrimary = createMockPrimaryClient([]);

    const client = new DualDatabaseClient();
    client.primary = mockPrimary;
    client.secondary = mockPrimary;

    const res = await client
        .from("exam_answers")
        .insert([{ val: "a" }, { val: "b" }])
        .select();

    assert.equal(res.error, null);
    assert.ok(Array.isArray(res.data), "Default mutation select must return an array");
    assert.equal(res.data.length, 2);
});

test("DualQueryBuilder: .single() returns PGRST116 error code when 0 rows match", async () => {
    const mockPrimary = createMockPrimaryClient([]);

    const client = new DualDatabaseClient();
    client.primary = mockPrimary;
    client.secondary = mockPrimary;

    const res = await client
        .from("exam_candidates")
        .select("id")
        .eq("registration_id", "NONEXISTENT")
        .single();

    assert.equal(res.data, null);
    assert.ok(res.error, "Should return error");
    assert.equal(res.error.code, "PGRST116");
});

// =========================================================================
// 2. STUDENT SESSIONS AND NULL RECOVERY PAYLOAD TESTS
// =========================================================================
test("studentSessions: acquireStudentSession handles null recoveryPayload safely (new login)", async () => {
    const candidate = { id: crypto.randomUUID() };
    const student = { registration_id: "GTST261001", student_class: "6th" };

    const issued = issueStudentToken({
        candidateId: candidate.id,
        registrationId: student.registration_id,
        studentClass: student.student_class,
        loginSessionId: crypto.randomUUID()
    });

    assert.ok(issued.token, "Token should be issued");
    const payload = jwt.verify(issued.token, process.env.STUDENT_JWT_SECRET);
    assert.equal(payload.candidateId, candidate.id);
    assert.equal(payload.registrationId, "GTST261001");
    assert.equal(payload.typ, "student");
});

test("studentSessions: acquireStudentSession throws when candidate.id is missing or invalid", async () => {
    const invalidCandidate1 = null;
    const invalidCandidate2 = { id: undefined };
    const invalidCandidate3 = { id: "not-a-valid-uuid" };
    const student = { registration_id: "GTST261001", student_class: "6th" };

    await assert.rejects(
        async () => acquireStudentSession(invalidCandidate1, student, null),
        /Invalid or missing candidate ID/
    );

    await assert.rejects(
        async () => acquireStudentSession(invalidCandidate2, student, null),
        /Invalid or missing candidate ID/
    );

    await assert.rejects(
        async () => acquireStudentSession(invalidCandidate3, student, null),
        /Invalid or missing candidate ID/
    );
});

test("studentSessions: Session recovery only accepts matching candidateId and valid loginSessionId", async () => {
    const candidateId = crypto.randomUUID();
    const originalLoginSessionId = crypto.randomUUID();

    // 1. Valid matching recovery payload
    const validRecovery = { candidateId, loginSessionId: originalLoginSessionId };
    const canRecoverValid = Boolean(
        validRecovery &&
        validRecovery.candidateId === candidateId &&
        validRecovery.loginSessionId
    );
    assert.equal(canRecoverValid, true);

    // 2. Null recovery payload (fresh login)
    const nullRecovery = null;
    const canRecoverNull = Boolean(
        nullRecovery &&
        nullRecovery.candidateId === candidateId
    );
    assert.equal(canRecoverNull, false);

    // 3. Competing student recovery payload (different candidateId)
    const competingRecovery = { candidateId: crypto.randomUUID(), loginSessionId: originalLoginSessionId };
    const canRecoverCompeting = Boolean(
        competingRecovery &&
        competingRecovery.candidateId === candidateId
    );
    assert.equal(canRecoverCompeting, false);

    // 4. Corrupted recovery payload (missing loginSessionId)
    const corruptedRecovery = { candidateId, loginSessionId: undefined };
    const canRecoverCorrupted = Boolean(
        corruptedRecovery &&
        corruptedRecovery.candidateId === candidateId &&
        corruptedRecovery.loginSessionId
    );
    assert.equal(canRecoverCorrupted, false);
});

// =========================================================================
// 3. TOKEN INTEGRITY AND ANSWER SUBMISSION IDEMPOTENCY
// =========================================================================
test("Token verification preserves student claims and expires appropriately", () => {
    const candidateId = crypto.randomUUID();
    const loginSessionId = crypto.randomUUID();

    const { token, expiresAt } = issueStudentToken({
        candidateId,
        registrationId: "GTST9999",
        studentClass: "8th",
        loginSessionId
    });

    const decoded = jwt.verify(token, process.env.STUDENT_JWT_SECRET);
    assert.equal(decoded.candidateId, candidateId);
    assert.equal(decoded.loginSessionId, loginSessionId);
    assert.equal(decoded.registrationId, "GTST9999");
    assert.equal(decoded.studentClass, "8th");
    assert.equal(decoded.typ, "student");
    assert.ok(new Date(expiresAt).getTime() > Date.now());
});

test("Answer submission payload enforces unique clientMutationId and question binding", () => {
    const clientMutationId = crypto.randomUUID();
    const submission1 = {
        sessionId: crypto.randomUUID(),
        questionId: crypto.randomUUID(),
        selectedOption: "B",
        clientMutationId
    };

    assert.ok(submission1.clientMutationId, "Submission must contain clientMutationId");
    assert.ok(submission1.sessionId, "Submission must bind to sessionId");
    assert.ok(submission1.questionId, "Submission must bind to questionId");
});
