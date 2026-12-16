
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");

process.env.STUDENT_JWT_SECRET = crypto.randomBytes(32).toString("hex");
process.env.ADMIN_JWT_SECRET = crypto.randomBytes(32).toString("hex");
process.env.NODE_ENV = "test";

const { createMemorySupabase } = require("./helpers/memorySupabase");

const db = createMemorySupabase({
    exams: [{
        id: crypto.randomUUID(),
        status: "ACTIVE",
        exam_code: "CASE-TEST",
        exam_name: "Case Test",
        seconds_per_question: 60
    }],
    exam_candidates: [],
    student_login_sessions: [],
    student_presence: []
});

const registrationDb = createMemorySupabase({
    registrations: []
});

for (const [file, client] of [
    ["examSupabase.js", db],
    ["registrationSupabase.js", registrationDb]
]) {
    const filename = path.join(__dirname, "..", "src", "config", file);
    require.cache[filename] = {
        id: filename,
        filename,
        loaded: true,
        exports: client
    };
}

const app = require("../src/server");

let server;
let baseUrl;

test.before(async () => {
    await new Promise((resolve) => {
        server = app.listen(0, "127.0.0.1", resolve);
    });

    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => new Promise((resolve) => server.close(resolve)));

let serial = 100;

function registration({
    paymentStatus = "SUCCESS",
    aadhaarNumber,
    dateOfBirth
} = {}) {
    serial += 1;

    const row = {
        id: crypto.randomUUID(),
        registration_id: `GTST-CASE-${serial}`,
        hall_ticket_number: `GTS/CASE${serial}`,
        aadhaar_number: aadhaarNumber ?? String(100000000000 + serial),
        dob: dateOfBirth ?? "2003-01-01",
        full_name: "Case Student",
        student_class: "10",
        payment_status: paymentStatus
    };

    registrationDb.db.tables.registrations.push(row);
    return row;
}

async function login(aadhaarNumber, dateOfBirth) {
    const response = await fetch(
        `${baseUrl}/api/exam/auth/login`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ aadhaarNumber, dateOfBirth })
        }
    );

    return {
        status: response.status,
        body: await response.json()
    };
}

test("Valid Aadhaar and DOB log in successfully", async () => {
    const row = registration();

    const result = await login(row.aadhaar_number, row.dob);

    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.ok(result.body.token);
    assert.equal(
        result.body.student.registrationId,
        row.registration_id
    );
    assert.equal(
        result.body.student.hallTicketNumber,
        row.hall_ticket_number
    );

    assert.ok(
        db.db.tables.exam_candidates.some(
            (candidate) =>
                candidate.registration_id === row.registration_id
        )
    );
});

test("Aadhaar whitespace is ignored and DOB surrounding spaces are trimmed", async () => {
    const row = registration();

    const result = await login(
        `  ${row.aadhaar_number.slice(0, 4)} ${row.aadhaar_number.slice(4)}  `,
        ` ${row.dob} `
    );

    assert.equal(result.status, 200, JSON.stringify(result.body));
});

test("Aadhaar and DOB must match the same registration", async () => {
    const a = registration({
        dateOfBirth: "2003-01-01"
    });

    const b = registration({
        dateOfBirth: "2005-06-15"
    });

    const result = await login(
        a.aadhaar_number,
        b.dob
    );

    assert.equal(result.status, 401);
    assert.equal(result.body.token, undefined);
});

test("Incorrect Aadhaar or DOB is rejected", async () => {
    const row = registration();

    const wrongAadhaar = await login("999999999999", row.dob);
    assert.equal(wrongAadhaar.status, 401);
    assert.equal(wrongAadhaar.body.token, undefined);

    const wrongDob = await login(row.aadhaar_number, "2002-12-31");
    assert.equal(wrongDob.status, 401);
    assert.equal(wrongDob.body.token, undefined);
});

test("Valid DD-MM-YYYY, DD/MM/YYYY and DD-Mon-YYYY DOB formats normalize cleanly for login", async () => {
    for (const validVariant of ["2003-01-01", "01-01-2003", "01/01/2003", "1-Jan-2003"]) {
        const row = registration({ dateOfBirth: "2003-01-01" });
        const okRes = await login(row.aadhaar_number, validVariant);
        assert.equal(
            okRes.status,
            200,
            `${validVariant}: ${JSON.stringify(okRes.body)}`
        );
        assert.ok(okRes.body.token);
    }

    const row = registration({ dateOfBirth: "2003-01-01" });
    const wrongNormalized = await login(row.aadhaar_number, "02-01-2003");
    assert.equal(wrongNormalized.status, 401);
    assert.equal(wrongNormalized.body.token, undefined);
});

test("Malformed Aadhaar and DOB are rejected", async () => {
    const invalidInputs = [
        ["", "2003-01-01"],
        ["12345", "2003-01-01"],
        ["12345678901A", "2003-01-01"],
        ["123456789012", ""],
        ["123456789012", "13-13-2003"],
        ["123456789012", "30-02-2003"],
        ["123456789012", "2003-02-30"],
        ["123456789012", "01-Xyz-2003"],
        ["123456789012", "not-a-date"]
    ];

    for (const [aadhaarNumber, dateOfBirth] of invalidInputs) {
        const result = await login(aadhaarNumber, dateOfBirth);

        assert.equal(
            result.status,
            400,
            `${aadhaarNumber} / ${dateOfBirth}: ${JSON.stringify(result.body)}`
        );

        assert.equal(result.body.token, undefined);
    }
});

test("SQL-like and wildcard characters cannot bypass identity verification", async () => {
    const row = registration();

    const attempts = [
        ["%%%%%%%%%%%%", row.dob],
        ["____________", row.dob],
        ["123456789012", "2003-01-01' OR '1'='1"],
        [`${row.aadhaar_number},dob.neq.x`, row.dob]
    ];

    for (const [aadhaarNumber, dateOfBirth] of attempts) {
        const result = await login(aadhaarNumber, dateOfBirth);

        assert.ok(
            [400, 401].includes(result.status),
            `${aadhaarNumber} / ${dateOfBirth}: ${JSON.stringify(result.body)}`
        );

        assert.equal(result.body.token, undefined);
    }
});

test("Duplicate Aadhaar and DOB matches are rejected as ambiguous", async () => {
    const row = registration();

    registration({
        aadhaarNumber: row.aadhaar_number,
        dateOfBirth: row.dob
    });

    const result = await login(row.aadhaar_number, row.dob);

    assert.equal(result.status, 409);
    assert.equal(result.body.token, undefined);
});

test("Only students with successful payment (SUCCESS or PAID) in Registration Supabase can log in", async () => {
    for (const blockedStatus of ["PENDING", "FAILED", "UNPAID", "", null]) {
        const row = registration({ paymentStatus: blockedStatus });
        const result = await login(row.aadhaar_number, row.dob);

        assert.equal(result.status, 403, `${String(blockedStatus)}: ${JSON.stringify(result.body)}`);
        assert.equal(result.body.code, "PAYMENT_NOT_COMPLETED");
        assert.equal(result.body.token, undefined);
        assert.equal(
            db.db.tables.exam_candidates.some((c) => c.registration_id === row.registration_id),
            false,
            "Unpaid student must not be provisioned in exam_candidates"
        );
    }

    for (const allowedStatus of ["SUCCESS", "success", "PAID"]) {
        const row = registration({ paymentStatus: allowedStatus });
        const result = await login(row.aadhaar_number, row.dob);

        assert.equal(result.status, 200, `${allowedStatus}: ${JSON.stringify(result.body)}`);
        assert.ok(result.body.token);
    }
});
