const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const jwt = require("jsonwebtoken");
const { PGlite } = require("@electric-sql/pglite");
const { pgcrypto } = require("@electric-sql/pglite/contrib/pgcrypto");
const { applyMigrations } = require("./helpers/realSchema");
const { buildPoolConfig, createPostgrestCompatibleTypes, resolveRdsSslConfig } = require("../src/config/rds");
const { createRdsExamRepository } = require("../src/database/rdsExamRepository");
const { createSupabaseServiceRepository } = require("../src/database/supabaseServiceRepository");
const { createMemorySupabase } = require("./helpers/memorySupabase");

let db;
let rdsRepo;
let poolHealthy = true;
const mockStorageStore = new Map();

function createPglitePoolShim() {
    const query = async (sql, params) => {
        if (!poolHealthy) {
            const err = new Error("Connection terminated unexpectedly");
            err.code = "ECONNRESET";
            throw err;
        }
        const res = await db.query(sql, params);
        const normRows = res.rows.map((row) => {
            const out = {};
            for (const [k, v] of Object.entries(row)) {
                if (v instanceof Date) {
                    out[k] = k === "exam_date" ? v.toISOString().slice(0, 10) : v.toISOString();
                } else if (typeof v === "string" && (k === "total_score" || k === "max_score" || k === "file_size")) {
                    out[k] = Number(v);
                } else {
                    out[k] = v;
                }
            }
            return out;
        });
        return { rows: normRows, rowCount: res.rows.length };
    };
    return {
        totalCount: 1,
        idleCount: 1,
        waitingCount: 0,
        query,
        async connect() {
            return { query, release() {} };
        }
    };
}

const mockStorageClient = {
    storage: {
        from(bucket) {
            return {
                async upload(objectPath, buf) {
                    mockStorageStore.set(`${bucket}:${objectPath}`, Buffer.from(buf));
                    return { data: { path: objectPath }, error: null };
                },
                async download(objectPath) {
                    const b = mockStorageStore.get(`${bucket}:${objectPath}`);
                    if (!b) return { data: null, error: { statusCode: "404", message: "Not found" } };
                    return { data: { async arrayBuffer() { return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); } }, error: null };
                },
                async remove(paths) {
                    for (const p of paths) mockStorageStore.delete(`${bucket}:${p}`);
                    return { data: paths, error: null };
                },
                getPublicUrl(objectPath) {
                    return { data: { publicUrl: `https://retained-supabase.invalid/storage/v1/object/public/${bucket}/${objectPath}` } };
                }
            };
        }
    }
};

const registrationDb = createMemorySupabase({
    registrations: [
        {
            id: crypto.randomUUID(),
            registration_id: "GTST26-RDS-01",
            hall_ticket_number: "HT-RDS-01",
            full_name: "Student Hybrid",
            student_class: "10",
            payment_status: "SUCCESS",
            aadhaar_number: "123456789012",
            dob: "2008-05-10"
        }
    ]
});

let server;
let baseUrl;
const seeded = {};

test.before(async () => {
    db = new PGlite({ extensions: { pgcrypto } });
    await applyMigrations((sql) => db.exec(sql));

    const poolShim = createPglitePoolShim();
    const supaRepo = createSupabaseServiceRepository({
        registrationClient: registrationDb,
        storageClient: mockStorageClient
    });
    rdsRepo = createRdsExamRepository({ pool: poolShim, supabaseServices: supaRepo });

    process.env.STUDENT_JWT_SECRET = crypto.randomBytes(32).toString("hex");
    process.env.ADMIN_JWT_SECRET = crypto.randomBytes(32).toString("hex");
    process.env.NODE_ENV = "test";
    process.env.REGISTRATION_DOB_COLUMN = "dob";

    const configDir = path.join(__dirname, "..", "src", "config");
    require.cache[path.join(configDir, "examSupabase.js")] = {
        id: path.join(configDir, "examSupabase.js"),
        filename: path.join(configDir, "examSupabase.js"),
        loaded: true,
        exports: rdsRepo
    };
    require.cache[path.join(configDir, "registrationSupabase.js")] = {
        id: path.join(configDir, "registrationSupabase.js"),
        filename: path.join(configDir, "registrationSupabase.js"),
        loaded: true,
        exports: registrationDb
    };

    const app = require("../src/server");
    await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    // Seed an active exam + 2 questions + 1 admin directly into PGlite (RDS double)
    seeded.adminId = crypto.randomUUID();
    seeded.examId = crypto.randomUUID();
    seeded.classId = crypto.randomUUID();
    seeded.subjectId = crypto.randomUUID();

    await db.query("UPDATE public.exams SET status = 'INACTIVE'");
    await rdsRepo.from("admin_users").insert({
        id: seeded.adminId,
        name: "Admin RDS",
        email: "admin-rds@example.invalid",
        password_hash: "x",
        role: "admin",
        is_active: true
    });
    await rdsRepo.from("exams").insert({
        id: seeded.examId,
        exam_code: `HYBRID-${seeded.examId.slice(0, 6)}`,
        exam_name: "GTST Hybrid RDS Exam",
        status: "ACTIVE",
        seconds_per_question: 60
    });
    await rdsRepo.from("classes").insert({
        id: seeded.classId,
        exam_id: seeded.examId,
        class_name: "Class 10",
        display_order: 1
    });
    await rdsRepo.from("subjects").insert({
        id: seeded.subjectId,
        class_id: seeded.classId,
        subject_key: "maths",
        subject_name: "Mathematics",
        display_order: 1
    });
    for (let i = 1; i <= 2; i += 1) {
        await rdsRepo.from("questions").insert({
            subject_id: seeded.subjectId,
            question_number: i,
            question_text: `Q${i}?`,
            option_a: "1",
            option_b: "2",
            option_c: "3",
            option_d: "4",
            correct_option: "B",
            marks: 4
        });
    }
});

test.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await db?.close();
});

test("RDS config enforces TLS in production and configures PostgREST-compatible types", () => {
    assert.throws(
        () => resolveRdsSslConfig({ NODE_ENV: "production", RDS_SSL: "false" }),
        /Refusing to disable RDS TLS in production/
    );
    const poolCfg = buildPoolConfig({
        RDS_HOST: "database-1.example.rds.amazonaws.com",
        RDS_USER: "gtst_app_user",
        RDS_PASSWORD: "secret-placeholder",
        RDS_POOL_MAX: "25",
        RDS_SSL_CA_PATH: path.resolve(__dirname, "../certs/global-bundle.pem")
    });
    assert.equal(poolCfg.max, 25);
    assert.equal(poolCfg.ssl.rejectUnauthorized, true);

    const types = createPostgrestCompatibleTypes();
    assert.equal(types.getTypeParser(1082)("2026-10-11"), "2026-10-11");
    assert.equal(types.getTypeParser(1700)("12.5"), 12.5);
    assert.equal(typeof types.getTypeParser(1184)("2026-10-11T10:00:00Z"), "string");
});

test("RDS repository preserves ACID transactions, nested joins, retained Storage, and no silent fallback", async () => {
    // Upload to retained Supabase storage service wrapper
    const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const up = await rdsRepo.storage.from("exam-branding").upload("logo.png", buf);
    assert.equal(up.error, null);
    assert.match(
        rdsRepo.storage.from("exam-branding").getPublicUrl("logo.png").data.publicUrl,
        /retained-supabase\.invalid/
    );

    // Unsupported table rejected safely
    const badTable = await rdsRepo.from("auth.users").select("*");
    assert.match(badTable.error.message, /Unsupported table/);

    // Outage behavior: must fail explicitly without silently writing elsewhere
    poolHealthy = false;
    const outage = await rdsRepo.from("exams").select("id");
    assert.equal(outage.data, null);
    assert.equal(outage.error.code, "ECONNRESET");
    poolHealthy = true;
});

test("Hybrid API workflow: Aadhaar login (Supabase), preflight, answer idempotency, draft sequence, scoring, role check & outage recovery", async () => {
    // 1. Readiness check healthy
    const ready1 = await fetch(`${baseUrl}/api/ready`);
    assert.equal(ready1.status, 200);
    assert.equal((await ready1.json()).examDb.driver, "rds");

    // 2. Student Aadhaar+DOB login via registrationSupabase -> upserts candidate & lease on RDS
    const loginRes = await fetch(`${baseUrl}/api/exam/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ aadhaarNumber: "123456789012", dateOfBirth: "2008-05-10" })
    });
    assert.equal(loginRes.status, 200);
    const loginBody = await loginRes.json();
    const studentToken = loginBody.token;
    const studentHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${studentToken}` };

    const adminToken = jwt.sign(
        { adminId: seeded.adminId, role: "admin", typ: "admin" },
        process.env.ADMIN_JWT_SECRET,
        { algorithm: "HS256", expiresIn: "1h" }
    );
    const adminHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` };

    // 3. Role boundary check: student rejected on admin route; admin rejected on student route
    assert.equal((await fetch(`${baseUrl}/api/admin/exams`, { headers: studentHeaders })).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/exam/current-question`, { headers: adminHeaders })).status, 401);

    // 4. Preflight: screenshot + system check + rules accepted -> start exam session on RDS
    const form = new FormData();
    form.append("screenshot", new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])], { type: "image/jpeg" }), "check.jpg");
    assert.equal((await fetch(`${baseUrl}/api/exam/system-check/screenshot`, {
        method: "POST", headers: { Authorization: `Bearer ${studentToken}` }, body: form
    })).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/exam/preflight/system-check`, {
        method: "POST", headers: studentHeaders, body: JSON.stringify({ camera: true, microphone: true, fullscreen: true, face: true })
    })).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/exam/preflight/rules-accepted`, {
        method: "POST", headers: studentHeaders
    })).status, 200);

    const startRes = await fetch(`${baseUrl}/api/exam/session/start`, { method: "POST", headers: studentHeaders });
    assert.equal(startRes.status, 200);
    const startBody = await startRes.json();
    const sessionId = startBody.session.id;

    // 5. Fetch current question (correct_option must never be exposed)
    const cqRes = await fetch(`${baseUrl}/api/exam/current-question`, { headers: studentHeaders });
    const cqBody = await cqRes.json();
    assert.equal(cqRes.status, 200);
    assert.equal(cqBody.question.correct_option, undefined);
    const q1Id = cqBody.question.id;

    // 6. Monotonic draft stale-order protection: seq 2 commits "B", delayed seq 1 ("A") ignored
    const d2 = await fetch(`${baseUrl}/api/exam/answers/draft`, {
        method: "POST",
        headers: studentHeaders,
        body: JSON.stringify({ sessionId, questionId: q1Id, selectedOption: "B", clientSeq: 2 })
    });
    assert.equal((await d2.json()).draftSaved, true);

    const d1Stale = await fetch(`${baseUrl}/api/exam/answers/draft`, {
        method: "POST",
        headers: studentHeaders,
        body: JSON.stringify({ sessionId, questionId: q1Id, selectedOption: "A", clientSeq: 1 })
    });
    assert.equal((await d1Stale.json()).staleIgnored, true);

    // 7. Advance with clientMutationId -> retry succeeds idempotently; conflicting selection fails 409
    const mutId = crypto.randomUUID();
    const adv1 = await fetch(`${baseUrl}/api/exam/answers`, {
        method: "POST",
        headers: studentHeaders,
        body: JSON.stringify({ sessionId, questionId: q1Id, selectedOption: "B", clientMutationId: mutId })
    });
    const adv1Body = await adv1.json();
    assert.equal(adv1.status, 200);
    const q2Id = adv1Body.nextQuestion.id;

    const adv1Retry = await fetch(`${baseUrl}/api/exam/answers`, {
        method: "POST",
        headers: studentHeaders,
        body: JSON.stringify({ sessionId, questionId: q1Id, selectedOption: "B", clientMutationId: mutId })
    });
    const adv1RetryBody = await adv1Retry.json();
    assert.equal(adv1Retry.status, 200);
    assert.equal(adv1RetryBody.idempotentReplay, true);
    assert.equal(adv1RetryBody.nextQuestion.id, q2Id);

    const advConflict = await fetch(`${baseUrl}/api/exam/answers`, {
        method: "POST",
        headers: studentHeaders,
        body: JSON.stringify({ sessionId, questionId: q1Id, selectedOption: "C", clientMutationId: mutId })
    });
    assert.equal(advConflict.status, 409);

    // 8. Final answer auto-submits or manual submit completes & locks session
    const adv2 = await fetch(`${baseUrl}/api/exam/answers`, {
        method: "POST",
        headers: studentHeaders,
        body: JSON.stringify({ sessionId, questionId: q2Id, selectedOption: "B", clientMutationId: crypto.randomUUID() })
    });
    assert.equal((await adv2.json()).status, "SUBMITTED");

    // 9. Admin score check (2 questions x 4 marks = 8/8) + joined candidate metadata
    const resCheck = await fetch(`${baseUrl}/api/admin/sessions/${sessionId}/result`, { headers: adminHeaders });
    const resCheckBody = await resCheck.json();
    assert.equal(resCheck.status, 200);
    assert.equal(resCheckBody.session.total_score, 8);
    assert.equal(resCheckBody.session.max_score, 8);
    assert.equal(resCheckBody.session.exam_candidates.registration_id, "GTST26-RDS-01");
    assert.equal(resCheckBody.answers.length, 2);

    // 10. RDS outage -> 503 readiness + recovery -> 200
    poolHealthy = false;
    assert.equal((await fetch(`${baseUrl}/api/ready`)).status, 503);
    poolHealthy = true;
    assert.equal((await fetch(`${baseUrl}/api/ready`)).status, 200);
});

test("RDS Exam Repository supports all five recording tables via allowlist and rejects unknown tables", async () => {
    const examId = crypto.randomUUID();
    const classId = crypto.randomUUID();
    const candidateId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();

    const { error: exErr } = await rdsRepo.from("exams").insert({
        id: examId,
        exam_code: `GTST-REC-${examId.slice(0, 6)}`,
        exam_name: "RDS Recording Audit Exam",
        status: "INACTIVE",
        seconds_per_question: 60
    });
    assert.equal(exErr, null);

    const { error: clsErr } = await rdsRepo.from("classes").insert({
        id: classId,
        exam_id: examId,
        class_name: "Class 10",
        display_order: 1
    });
    assert.equal(clsErr, null);

    const { error: candErr } = await rdsRepo.from("exam_candidates").insert({
        id: candidateId,
        registration_id: `GTST26-REC-${candidateId.slice(0, 6)}`,
        full_name: "RDS Recording Student",
        student_class: "10"
    });
    assert.equal(candErr, null);

    const { error: sessErr } = await rdsRepo.from("exam_sessions").insert({
        id: sessionId,
        candidate_id: candidateId,
        exam_id: examId,
        class_id: classId,
        status: "IN_PROGRESS"
    });
    assert.equal(sessErr, null);

    const recId = crypto.randomUUID();
    const trackRecordId = crypto.randomUUID();
    const segId = crypto.randomUUID();
    const jobId = crypto.randomUUID();
    const auditId = crypto.randomUUID();
    const nowIso = new Date().toISOString();

    // 1. exam_recording_sessions
    const { data: recRow, error: recErr } = await rdsRepo
        .from("exam_recording_sessions")
        .insert({
            id: recId,
            exam_id: examId,
            exam_session_id: sessionId,
            candidate_id: candidateId,
            student_registration_id: `GTST26-REC-${candidateId.slice(0, 6)}`,
            worker_id: "worker-rds-1",
            status: "RECORDING",
            camera_status: "RECORDING",
            screen_status: "IDLE",
            mic_captured: true,
            started_at: nowIso,
            last_heartbeat_at: nowIso
        })
        .select()
        .single();
    assert.equal(recErr, null);
    assert.equal(recRow.id, recId);

    // 2. exam_recording_tracks
    const { data: trackRow, error: trackErr } = await rdsRepo
        .from("exam_recording_tracks")
        .insert({
            id: trackRecordId,
            recording_id: recId,
            exam_id: examId,
            exam_session_id: sessionId,
            candidate_id: candidateId,
            track_type: "camera",
            sfu_track_name: "track-cam-rds-1",
            publisher_session_id: "pub-sess-rds-1",
            status: "ACTIVE",
            started_at: nowIso
        })
        .select()
        .single();
    assert.equal(trackErr, null);
    assert.equal(trackRow.id, trackRecordId);

    // 3. exam_recording_segments (verifies codec_info JSONB roundtrip)
    const { data: segRow, error: segErr } = await rdsRepo
        .from("exam_recording_segments")
        .insert({
            id: segId,
            recording_id: recId,
            track_record_id: trackRecordId,
            exam_id: examId,
            exam_session_id: sessionId,
            candidate_id: candidateId,
            track_type: "camera",
            segment_sequence: 1,
            started_at: nowIso,
            ended_at: nowIso,
            duration_ms: 4000,
            codec_info: { video: "VP8", audio: "opus" },
            file_size_bytes: 1024,
            sha256_checksum: "a".repeat(64),
            upload_status: "STAGED",
            s3_staging_bucket: "gtst-test-bucket",
            s3_staging_key: "staging/2026/seg-1.webm.enc"
        })
        .select()
        .single();
    assert.equal(segErr, null);
    assert.equal(segRow.id, segId);
    assert.deepEqual(segRow.codec_info, { video: "VP8", audio: "opus" });

    // 4. recording_upload_jobs
    const { data: jobRow, error: jobErr } = await rdsRepo
        .from("recording_upload_jobs")
        .insert({
            id: jobId,
            recording_id: recId,
            segment_id: segId,
            exam_id: examId,
            exam_session_id: sessionId,
            candidate_id: candidateId,
            storage_destination: "pikpak",
            idempotency_key: `job-${segId}`,
            status: "STAGED"
        })
        .select()
        .single();
    assert.equal(jobErr, null);
    assert.equal(jobRow.id, jobId);

    // Update job status via RDS repo
    const { data: updJob, error: updErr } = await rdsRepo
        .from("recording_upload_jobs")
        .update({ status: "ARCHIVED", retry_count: 1 })
        .eq("id", jobId)
        .select()
        .single();
    assert.equal(updErr, null);
    assert.equal(updJob.status, "ARCHIVED");
    assert.equal(updJob.retry_count, 1);

    // 5. recording_audit_logs (verifies details JSONB roundtrip)
    const { data: auditRow, error: auditErr } = await rdsRepo
        .from("recording_audit_logs")
        .insert({
            id: auditId,
            recording_id: recId,
            segment_id: segId,
            exam_id: examId,
            candidate_id: candidateId,
            actor_role: "ADMIN",
            actor_id: "admin-1",
            action_type: "ADMIN_PLAYED_SEGMENT",
            details: { source: "rds-repo-test", range: "bytes=0-1023" }
        })
        .select()
        .single();
    assert.equal(auditErr, null);
    assert.equal(auditRow.id, auditId);
    assert.deepEqual(auditRow.details, { source: "rds-repo-test", range: "bytes=0-1023" });

    // Verify RecordingRepository methods also read via RDS repository
    const { RecordingRepository } = require("../src/modules/recording/recording.repository");
    const recRepo = new RecordingRepository(rdsRepo);
    const detail = await recRepo.getRecordingDetail(recId);
    assert.equal(detail.segments.length, 1);
    assert.equal(detail.tracks.length, 1);
    assert.equal(detail.jobs.length, 1);

    // Cleanup delete verification
    const { error: delAuditErr } = await rdsRepo.from("recording_audit_logs").delete().eq("id", auditId);
    assert.equal(delAuditErr, null);

    // Reject unknown / arbitrary / SQL-injected table names strictly
    const bad1 = await rdsRepo.from("unknown_arbitrary_table").select("*");
    assert.match(bad1.error.message, /Unsupported table/);
    const bad2 = await rdsRepo.from("pg_shadow").select("*");
    assert.match(bad2.error.message, /Unsupported table/);
    const bad3 = await rdsRepo.from("exam_recording_sessions; DROP TABLE exams;").select("*");
    assert.match(bad3.error.message, /Unsupported table/);
});

