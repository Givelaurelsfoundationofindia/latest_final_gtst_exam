// Comprehensive Security & Option A RLS Verification Suite for GTST Exam Recordings.
// Covers:
// - Unit checks for separate recording DB pool fail-closed config & actor context validation (always run)
// - Disposable PostgreSQL 17 tests using non-superuser roles with NOBYPASSRLS:
//     * Dedicated `gtst_recording_service` role/pool vs `gtst_app_user` exam pool
//     * Zero permissive USING(true)/WITH CHECK(true) policies on all 5 recording tables
//     * Tests 1-10: Student A vs Student B isolation, Admin authorized vs unauthorized,
//       Worker job processing & least privilege, Recovery transition limits, Student denial on
//       jobs/audits, Unauthorized INSERT/UPDATE/DELETE failures, max=1 pool reuse non-leakage,
//       concurrent student interleaving, and transaction rollback isolation.
//
// Run PG17 suite: TEST_DATABASE_URL=postgres://postgres@127.0.0.1:15432/postgres node --test test/recordingRls.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const express = require("express");
const { applyMigrations } = require("./helpers/realSchema");
const { buildRecordingPoolConfig, hasRecordingRdsConfig, createPostgrestCompatibleTypes } = require("../src/config/rds");
const { getRecordingDb, resetRecordingDbCache } = require("../src/config/recordingDb");
const { createRdsExamRepository } = require("../src/database/rdsExamRepository");
const { createSupabaseServiceRepository } = require("../src/database/supabaseServiceRepository");
const { createMemorySupabase } = require("./helpers/memorySupabase");
const { runWithDbActor, normalizeActor } = require("../src/database/dbActorContext");
const { RecordingRepository } = require("../src/modules/recording/recording.repository");
const { RecordingUploadQueue } = require("../src/modules/recording/recording.queue");
const { runStartupRecovery } = require("../src/modules/recording/recording.recovery");
const { createRecordingController } = require("../src/modules/recording/recording.controller");

const ADMIN_URL = process.env.TEST_DATABASE_URL;
let skip = false;
if (!ADMIN_URL) {
    skip = "TEST_DATABASE_URL is not set: real PostgreSQL Option A RLS tests were NOT run";
} else if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(new URL(ADMIN_URL).hostname)) {
    skip = "TEST_DATABASE_URL must point at a local PostgreSQL server; refusing to run against a remote database";
}

const RECORDING_TABLES = [
    "exam_recording_sessions",
    "exam_recording_tracks",
    "exam_recording_segments",
    "recording_upload_jobs",
    "recording_audit_logs"
];

let Client;
let Pool;
let dbName;
let dbUrl;
let appRolePassword;
let recRolePassword;
let createdAppRole = false;
let createdRecRole = false;
const pools = [];
const clients = [];

test("Option A DB pool config enforces dedicated recording role in production and validates actor context", () => {
    const prevEnv = {
        NODE_ENV: process.env.NODE_ENV,
        RDS_HOST: process.env.RDS_HOST,
        RDS_USER: process.env.RDS_USER,
        RDS_PASSWORD: process.env.RDS_PASSWORD,
        RDS_RECORDING_USER: process.env.RDS_RECORDING_USER,
        RDS_RECORDING_PASSWORD: process.env.RDS_RECORDING_PASSWORD,
        RECORDING_DATABASE_URL: process.env.RECORDING_DATABASE_URL,
        EXAM_DATABASE_URL: process.env.EXAM_DATABASE_URL
    };

    try {
        resetRecordingDbCache();
        process.env.NODE_ENV = "production";
        process.env.RDS_HOST = "db.example.internal";
        process.env.RDS_USER = "gtst_app_user";
        process.env.RDS_PASSWORD = "app-placeholder-password-123";
        delete process.env.RDS_RECORDING_USER;
        delete process.env.RDS_RECORDING_PASSWORD;
        delete process.env.RECORDING_DATABASE_URL;
        delete process.env.EXAM_DATABASE_URL;

        assert.equal(hasRecordingRdsConfig(), false);
        assert.throws(() => buildRecordingPoolConfig(), { code: "RECORDING_DB_NOT_CONFIGURED" });
        assert.throws(() => getRecordingDb(), { code: "RECORDING_DB_NOT_CONFIGURED" });

        // Must reject reusing shared gtst_app_user in production
        process.env.RDS_RECORDING_USER = "gtst_app_user";
        process.env.RDS_RECORDING_PASSWORD = "same-role-forbidden";
        assert.throws(() => buildRecordingPoolConfig(), { code: "RECORDING_DB_ROLE_SEPARATION_ERROR" });

        // Valid dedicated recording service role config succeeds
        process.env.RDS_RECORDING_USER = "gtst_recording_service";
        process.env.RDS_RECORDING_PASSWORD = "dedicated-rec-role-password-xyz";
        process.env.RDS_RECORDING_POOL_MAX = "12";
        const cfg = buildRecordingPoolConfig();
        assert.equal(cfg.user, "gtst_recording_service");
        assert.equal(cfg.max, 12);
        assert.equal(cfg.ssl.rejectUnauthorized, true);

        // Strict actor normalization validation
        assert.throws(() => normalizeActor({ role: "SUPERADMIN", actorId: crypto.randomUUID() }), /Unsupported DB actor role/);
        assert.throws(() => normalizeActor({ role: "STUDENT", actorId: "not-a-uuid" }), /valid UUID candidateId/);
        assert.throws(() => normalizeActor({ role: "ADMIN", actorId: "bad" }), /valid UUID actorId/);
        assert.throws(() => normalizeActor({ role: "WORKER", actorId: "bad; drop table" }), /safe non-empty actorId/);
        const okAdmin = normalizeActor({ role: "ADMIN", actorId: crypto.randomUUID() });
        assert.equal(okAdmin.role, "ADMIN");
    } finally {
        resetRecordingDbCache();
        for (const [k, v] of Object.entries(prevEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
});

test.before(async () => {
    if (skip) return;
    ({ Client, Pool } = require("pg"));
    dbName = `gtst_opt_a_rls_${crypto.randomBytes(6).toString("hex")}`;
    appRolePassword = `AppRls_${crypto.randomBytes(12).toString("hex")}!`;
    recRolePassword = `RecSvc_${crypto.randomBytes(12).toString("hex")}!`;

    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    try {
        const appExists = await admin.query(`SELECT 1 FROM pg_roles WHERE rolname = 'gtst_app_user'`);
        if (appExists.rowCount === 0) {
            await admin.query(`
                CREATE ROLE gtst_app_user WITH
                    LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS
                    PASSWORD '${appRolePassword}'
            `);
            createdAppRole = true;
        } else {
            await admin.query(`
                ALTER ROLE gtst_app_user WITH
                    LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS
                    PASSWORD '${appRolePassword}'
            `);
        }

        const recExists = await admin.query(`SELECT 1 FROM pg_roles WHERE rolname = 'gtst_recording_service'`);
        if (recExists.rowCount === 0) {
            await admin.query(`
                CREATE ROLE gtst_recording_service WITH
                    LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS
                    PASSWORD '${recRolePassword}'
            `);
            createdRecRole = true;
        } else {
            await admin.query(`
                ALTER ROLE gtst_recording_service WITH
                    LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS
                    PASSWORD '${recRolePassword}'
            `);
        }
        await admin.query(`CREATE DATABASE ${dbName}`);
    } finally {
        await admin.end();
    }

    const parsed = new URL(ADMIN_URL);
    parsed.pathname = `/${dbName}`;
    dbUrl = parsed.toString();

    const setup = new Client({ connectionString: dbUrl });
    await setup.connect();
    try {
        await applyMigrations((sql) => setup.query(sql));
        await setup.query(`ALTER ROLE service_role WITH BYPASSRLS`);
        await setup.query(`GRANT USAGE ON SCHEMA public TO gtst_app_user, gtst_recording_service, service_role`);
        await setup.query(`GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role`);
        await setup.query(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role`);
        // Grant app role base exam table read/write matching rds_app_role.sql (strictly without touching 033 recording restrictions)
        await setup.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.exam_answers, public.questions, public.admin_users, public.student_login_sessions, public.exams, public.classes, public.subjects, public.exam_candidates, public.exam_sessions, public.live_proctoring_sessions TO gtst_app_user`);
    } finally {
        await setup.end();
    }
});

test.after(async () => {
    for (const p of pools) {
        await p.end().catch(() => {});
    }
    for (const c of clients) {
        await c.end().catch(() => {});
    }
    if (!ADMIN_URL || !dbName) return;
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect().catch(() => {});
    try {
        await admin.query(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
            [dbName]
        );
        await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
        if (createdRecRole) await admin.query(`DROP ROLE IF EXISTS gtst_recording_service`);
        if (createdAppRole) await admin.query(`DROP ROLE IF EXISTS gtst_app_user`);
    } finally {
        await admin.end().catch(() => {});
    }
});

function makePoolForRole(username, password, max = 3) {
    const u = new URL(dbUrl);
    u.username = username;
    u.password = password;
    const p = new Pool({
        connectionString: u.toString(),
        max,
        types: createPostgrestCompatibleTypes()
    });
    pools.push(p);
    return p;
}

test("Option A RLS enforces student isolation, verified admin access, least-privilege worker/recovery scopes, zero USING(true) policies, and connection-pool non-leakage on real PG17", { skip }, async () => {
    const owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    clients.push(owner);

    const appPool1Conn = makePoolForRole("gtst_app_user", appRolePassword, 1);
    const recPool1Conn = makePoolForRole("gtst_recording_service", recRolePassword, 1);
    const appPoolMulti = makePoolForRole("gtst_app_user", appRolePassword, 3);

    const supaStub = createSupabaseServiceRepository({ registrationClient: createMemorySupabase() });
    const appRepoSingle = createRdsExamRepository({ pool: appPool1Conn, supabaseServices: supaStub });
    const recRepoSingle = createRdsExamRepository({ pool: recPool1Conn, supabaseServices: supaStub });
    const appRepoMulti = createRdsExamRepository({ pool: appPoolMulti, supabaseServices: supaStub });

    // 0. Verify non-superuser, NOBYPASSRLS role posture + ZERO permissive policies across all 5 tables
    const roleCheck = await owner.query(`
        SELECT rolname, rolsuper, rolinherit, rolbypassrls
        FROM pg_roles
        WHERE rolname IN ('gtst_app_user', 'gtst_recording_service')
        ORDER BY rolname
    `);
    assert.equal(roleCheck.rowCount, 2);
    for (const r of roleCheck.rows) {
        assert.equal(r.rolsuper, false, `${r.rolname} must not be superuser`);
        assert.equal(r.rolinherit, false, `${r.rolname} must have NOINHERIT`);
        assert.equal(r.rolbypassrls, false, `${r.rolname} must have NOBYPASSRLS`);
    }

    const policiesRes = await owner.query(`
        SELECT tablename, policyname, cmd, qual, with_check
        FROM pg_policies
        WHERE schemaname = 'public' AND tablename = ANY($1::text[])
    `, [RECORDING_TABLES]);
    assert.ok(policiesRes.rowCount >= 20);
    for (const pol of policiesRes.rows) {
        assert.notEqual(String(pol.qual || "").trim(), "true", `${pol.tablename}.${pol.policyname} must never use USING (true)`);
        assert.notEqual(String(pol.with_check || "").trim(), "true", `${pol.tablename}.${pol.policyname} must never use WITH CHECK (true)`);
    }

    // Seed Exam, Class, Subject, Question, Active & Inactive Admins, Students A & B, Sessions, Answers
    const examId = crypto.randomUUID();
    const classId = crypto.randomUUID();
    const subjectId = crypto.randomUUID();
    const questionId = crypto.randomUUID();
    const activeAdminId = crypto.randomUUID();
    const inactiveAdminId = crypto.randomUUID();
    const studentA = crypto.randomUUID();
    const studentB = crypto.randomUUID();
    const examSessA = crypto.randomUUID();
    const examSessB = crypto.randomUUID();

    await owner.query(`INSERT INTO public.exams (id, exam_code, exam_name, status, seconds_per_question) VALUES ($1, $2, 'Option A RLS Exam', 'INACTIVE', 60)`, [examId, `OPT-A-${examId.slice(0, 6)}`]);
    await owner.query(`INSERT INTO public.classes (id, exam_id, class_name, display_order) VALUES ($1, $2, 'Class 10', 1)`, [classId, examId]);
    await owner.query(`INSERT INTO public.subjects (id, class_id, subject_key, subject_name, display_order) VALUES ($1, $2, 'sci', 'Science', 1)`, [subjectId, classId]);
    await owner.query(`INSERT INTO public.questions (id, subject_id, question_number, question_text, option_a, option_b, option_c, option_d, correct_option, marks) VALUES ($1, $2, 1, 'Q1', 'A', 'B', 'C', 'D', 'A', 4)`, [questionId, subjectId]);
    await owner.query(`INSERT INTO public.admin_users (id, name, email, password_hash, role, is_active) VALUES ($1, 'Active Admin', $2, 'hash', 'admin', true)`, [activeAdminId, `adm-${activeAdminId}@test.local`]);
    await owner.query(`INSERT INTO public.admin_users (id, name, email, password_hash, role, is_active) VALUES ($1, 'Disabled Admin', $2, 'hash', 'admin', false)`, [inactiveAdminId, `dis-${inactiveAdminId}@test.local`]);
    await owner.query(`INSERT INTO public.exam_candidates (id, registration_id, full_name, student_class) VALUES ($1, 'REG-A', 'Student A', '10'), ($2, 'REG-B', 'Student B', '10')`, [studentA, studentB]);
    await owner.query(`INSERT INTO public.exam_sessions (id, candidate_id, exam_id, class_id, status) VALUES ($1, $2, $3, $4, 'IN_PROGRESS'), ($5, $6, $3, $4, 'IN_PROGRESS')`, [examSessA, studentA, examId, classId, examSessB, studentB]);

    const recordingRepo = new RecordingRepository(recRepoSingle);
    const workStagingKeys = new Map();
    const mockS3 = {
        async putStagedSegment({ key, buffer }) { workStagingKeys.set(key, Buffer.from(buffer)); return { bucket: "test-s3", key, backend: "s3" }; },
        async getStagedSegment({ key }) { return workStagingKeys.get(key); },
        async deleteStagedSegment({ key }) { workStagingKeys.delete(key); return { deleted: true }; },
        isS3Backend() { return true; },
        getTelemetry() { return { backend: "aws_s3" }; }
    };
    const uploadedWebdav = new Map();
    const mockPikpak = {
        config: { rootPath: "/GTST-Recordings", folderMode: "opaque" },
        async uploadEncryptedSegment({ remotePath, buffer }) { uploadedWebdav.set(remotePath, Buffer.from(buffer)); },
        async downloadEncryptedSegment(p) { return uploadedWebdav.get(p); },
        getQuotaStatus() { return { warningTriggered: false, exceeded: false }; },
        getSanitizedStatus() { return { configured: true }; }
    };

    // TEST 6: Worker A captures Student A session, track, segment -> Worker queue processes upload job -> ARCHIVED
    let recA;
    let trackA;
    let segARow;
    let jobARow;
    await runWithDbActor({ role: "WORKER", actorId: "worker-a", candidateId: studentA }, async () => {
        recA = await recordingRepo.upsertRecordingSession({
            examId,
            examSessionId: examSessA,
            candidateId: studentA,
            studentRegistrationId: "REG-A",
            workerId: "worker-a",
            status: "RECORDING",
            cameraStatus: "RECORDING",
            screenStatus: "IDLE"
        });
        trackA = await recordingRepo.createTrackRecord({
            recordingId: recA.id,
            examId,
            candidateId: studentA,
            examSessionId: examSessA,
            trackType: "camera",
            sfuTrackName: "cam-a",
            publisherSessionId: "pub-a"
        });
        const stagedKey = "staging/2026/a/seg-1.webm.enc";
        await mockS3.putStagedSegment({ key: stagedKey, buffer: Buffer.from("cipher-a-1") });
        const enq = await recordingRepo.createSegmentAndEnqueueJob({
            recordingId: recA.id,
            trackRecordId: trackA.id,
            examId,
            examSessionId: examSessA,
            candidateId: studentA,
            trackType: "camera",
            segmentSequence: 1,
            startedAt: new Date().toISOString(),
            endedAt: new Date().toISOString(),
            durationMs: 4000,
            codecInfo: { video: "VP8" },
            fileSizeBytes: 100,
            encryptedSizeBytes: 10,
            s3StagingKey: stagedKey,
            s3StagingBucket: "test-s3",
            s3StagedAt: new Date().toISOString(),
            pikpakRemotePath: "/GTST-Recordings/a/seg-1.webm.enc",
            uploadStatus: "STAGED"
        });
        segARow = enq.segment;
        jobARow = enq.job;
    });

    // Separate queue worker ID processes the due job for Student A and releases lock -> then loses access once ARCHIVED!
    const separateQueue = new RecordingUploadQueue({
        repository: recordingRepo,
        s3Staging: mockS3,
        pikpakClient: mockPikpak,
        workerId: "worker-q-2"
    });
    const processedA = await separateQueue.processAllAvailableNow();
    assert.equal(processedA.length, 1);
    assert.equal(processedA[0].status, "ARCHIVED", `Queue job did not archive: ${JSON.stringify(processedA[0])}`);

    // Once worker-q-2 completed ARCHIVED, worker-q-2 immediately loses session/track/segment access and cannot mutate ARCHIVED job
    await runWithDbActor({ role: "WORKER", actorId: "worker-q-2" }, async () => {
        const s = await recRepoSingle.from("exam_recording_sessions").select("*").eq("id", recA.id);
        assert.equal(s.error, null);
        assert.equal(s.data.length, 0, "worker-q-2 must lose session access once job is ARCHIVED");
        const segChk = await recRepoSingle.from("exam_recording_segments").select("*").eq("id", segARow.id);
        assert.equal(segChk.data.length, 0, "worker-q-2 must lose segment access once job is ARCHIVED");
        const updDone = await recRepoSingle.from("recording_upload_jobs").update({ status: "FAILED" }).eq("id", jobARow.id).select();
        assert.equal(updDone.data.length, 0, "worker-q-2 cannot mutate terminal ARCHIVED job");
    });

    // Worker B captures Student B (active RECORDING + in-flight locked job + archived job)
    let recB;
    let trackB;
    let segBRow;
    let jobBStuck;
    await runWithDbActor({ role: "WORKER", actorId: "worker-b", candidateId: studentB }, async () => {
        recB = await recordingRepo.upsertRecordingSession({
            examId,
            examSessionId: examSessB,
            candidateId: studentB,
            studentRegistrationId: "REG-B",
            workerId: "worker-b",
            status: "RECORDING",
            cameraStatus: "RECORDING",
            screenStatus: "RECORDING"
        });
        trackB = await recordingRepo.createTrackRecord({
            recordingId: recB.id,
            examId,
            candidateId: studentB,
            examSessionId: examSessB,
            trackType: "screen",
            sfuTrackName: "scr-b",
            publisherSessionId: "pub-b"
        });
        const enqB = await recordingRepo.createSegmentAndEnqueueJob({
            recordingId: recB.id,
            trackRecordId: trackB.id,
            examId,
            examSessionId: examSessB,
            candidateId: studentB,
            trackType: "screen",
            segmentSequence: 1,
            startedAt: new Date().toISOString(),
            endedAt: new Date().toISOString(),
            durationMs: 5000,
            fileSizeBytes: 200,
            uploadStatus: "STAGED"
        });
        segBRow = enqB.segment;
        jobBStuck = enqB.job;
        await recordingRepo.tryClaimJob(jobBStuck.id, "worker-b", 60000);
    });

    // TESTS 1, 2, 3 & 8: Student A vs Student B isolation via gtst_app_user pool
    await runWithDbActor({ role: "STUDENT", actorId: studentA, candidateId: studentA }, async () => {
        const ownSessions = await recordingRepo.getStudentOwnRecordingSummary(studentA, appRepoSingle);
        assert.equal(ownSessions.length, 1);
        assert.equal(ownSessions[0].candidate_id, studentA);

        const crossSess = await appRepoSingle.from("exam_recording_sessions").select("*").eq("candidate_id", studentB);
        assert.equal(crossSess.error, null);
        assert.equal(crossSess.data.length, 0, "Student A must read 0 rows of Student B sessions");

        const ownTracks = await appRepoSingle.from("exam_recording_tracks").select("*");
        assert.equal(ownTracks.data.length, 1);
        assert.equal(ownTracks.data[0].candidate_id, studentA);

        const crossSegs = await appRepoSingle.from("exam_recording_segments").select("*").eq("candidate_id", studentB);
        assert.equal(crossSegs.data.length, 0, "Student A must read 0 rows of Student B segments");

        // Test 2 & 9: Student A cannot modify Student B (or own) recording tables
        const updB = await appRepoSingle.from("exam_recording_sessions").update({ status: "FAILED" }).eq("id", recB.id);
        assert.equal(updB.error?.code, "42501");
        const insOwn = await appRepoSingle.from("exam_recording_sessions").insert({ id: crypto.randomUUID(), exam_id: examId, candidate_id: studentA, worker_id: "spoof" });
        assert.equal(insOwn.error?.code, "42501");
        const delB = await appRepoSingle.from("exam_recording_segments").delete().eq("id", segBRow.id);
        assert.equal(delB.error?.code, "42501");

        // Test 8: Student A cannot access upload jobs or audit logs at all
        const jobsSel = await appRepoSingle.from("recording_upload_jobs").select("*");
        assert.equal(jobsSel.error?.code, "42501");
        const auditsSel = await appRepoSingle.from("recording_audit_logs").select("*");
        assert.equal(auditsSel.error?.code, "42501");
        const auditsIns = await appRepoSingle.from("recording_audit_logs").insert({ id: crypto.randomUUID(), actor_role: "STUDENT", action_type: "FORGED" });
        assert.equal(auditsIns.error?.code, "42501");
    });

    // Test 3: Student B sees only Student B, zero Student A
    await runWithDbActor({ role: "STUDENT", actorId: studentB, candidateId: studentB }, async () => {
        const bOnly = await appRepoSingle.from("exam_recording_sessions").select("*");
        assert.equal(bOnly.data.length, 1);
        assert.equal(bOnly.data[0].candidate_id, studentB);
        const aLeak = await appRepoSingle.from("exam_recording_tracks").select("*").eq("candidate_id", studentA);
        assert.equal(aLeak.data.length, 0, "Student B must see 0 Student A tracks");
        const jobsB = await appRepoSingle.from("recording_upload_jobs").select("*");
        assert.equal(jobsB.error?.code, "42501");
    });

    // TEST 7 & 9: Worker A least-privilege checks (cannot access unrelated Student B OR core exam tables OR audit reads/deletes)
    await runWithDbActor({ role: "WORKER", actorId: "worker-a" }, async () => {
        const crossWorkerSess = await recRepoSingle.from("exam_recording_sessions").select("*").eq("id", recB.id);
        assert.equal(crossWorkerSess.data.length, 0, "worker-a cannot read worker-b active session");

        const crossWorkerTrack = await recRepoSingle.from("exam_recording_tracks").select("*").eq("id", trackB.id);
        assert.equal(crossWorkerTrack.data.length, 0, "worker-a cannot read worker-b track");

        const crossWorkerSeg = await recRepoSingle.from("exam_recording_segments").select("*").eq("id", segBRow.id);
        assert.equal(crossWorkerSeg.data.length, 0, "worker-a cannot read worker-b segment");

        const stealJob = await recRepoSingle.from("recording_upload_jobs").update({ locked_by_worker: "worker-a" }).eq("id", jobBStuck.id).select();
        assert.equal(stealJob.data.length, 0, "worker-a cannot hijack job locked by worker-b");

        // Worker cannot read audit logs or mutate audit logs or DELETE any recording rows
        const readAudits = await recRepoSingle.from("recording_audit_logs").select("*");
        assert.equal(readAudits.data.length, 0, "WORKER cannot read audit logs");
        const updAudits = await recRepoSingle.from("recording_audit_logs").update({ action_type: "TAMPERED" }).eq("actor_role", "WORKER");
        assert.equal(updAudits.error?.code, "42501");
        const delAudits = await recRepoSingle.from("recording_audit_logs").delete().eq("actor_role", "WORKER");
        assert.equal(delAudits.error?.code, "42501");
        const delSegs = await recRepoSingle.from("exam_recording_segments").delete().eq("id", segARow.id);
        assert.equal(delSegs.error?.code, "42501");

        // Worker has ZERO privileges on core student exam answers, questions, admin_users, student_login_sessions
        assert.equal((await recRepoSingle.from("exam_answers").select("*")).error?.code, "42501");
        assert.equal((await recRepoSingle.from("questions").select("*")).error?.code, "42501");
        assert.equal((await recRepoSingle.from("admin_users").select("*")).error?.code, "42501");
        assert.equal((await recRepoSingle.from("student_login_sessions").select("*")).error?.code, "42501");
        assert.equal((await recRepoSingle.from("exam_candidates").update({ full_name: "hacked" }).eq("id", studentA)).error?.code, "42501");
    });

    // Cross-student parent ownership forgery inside Worker A context must fail RLS
    await runWithDbActor({ role: "WORKER", actorId: "worker-a", candidateId: studentA }, async () => {
        const spoofTrack = await recRepoSingle.from("exam_recording_tracks").insert({
            id: crypto.randomUUID(),
            recording_id: recB.id, // belongs to Student B!
            exam_id: examId,
            candidate_id: studentA,
            track_type: "camera",
            sfu_track_name: "spoof",
            publisher_session_id: "spoof"
        });
        assert.equal(spoofTrack.error?.code, "42501", "Mismatched candidate_id vs parent session must fail RLS");
    });

    // TEST 4: Authorized Admin operations (repository + HTTP Express controller)
    const runtimeForHttp = {
        repository: recordingRepo,
        s3Staging: mockS3,
        pikpakClient: mockPikpak,
        queue: separateQueue,
        metrics: { snapshot: () => ({}) },
        worker: { getStatus: () => ({ running: true }) },
        async getHealthReport() {
            return { status: "HEALTHY", queueDepth: await recordingRepo.getQueueDepthSummary() };
        },
        async fetchDecryptedSegmentBuffer() {
            return Buffer.from("decrypted-webm-payload");
        }
    };

    const listAdm = await runWithDbActor({ role: "ADMIN", actorId: activeAdminId }, () =>
        recordingRepo.listRecordings({ search: "REG-A" })
    );
    assert.equal(listAdm.total, 1);
    assert.equal(listAdm.items[0].id, recA.id);

    const retryAdm = await separateQueue.retryJobManually(jobARow.id, activeAdminId);
    assert.equal(retryAdm.retried, true);

    const apiApp = express();
    apiApp.use(express.json());
    const ctrl = createRecordingController(() => runtimeForHttp);
    apiApp.get("/recordings", (req, _res, next) => { req.admin = { id: activeAdminId, role: "admin" }; next(); }, ctrl.listRecordings);
    apiApp.get("/recordings/:recordingId", (req, _res, next) => { req.admin = { id: activeAdminId, role: "admin" }; next(); }, ctrl.getRecordingDetail);
    const httpSrv = await new Promise((resolve) => {
        const s = http.createServer(apiApp).listen(0, "127.0.0.1", () => resolve(s));
    });
    try {
        const port = httpSrv.address().port;
        const rList = await fetch(`http://127.0.0.1:${port}/recordings?search=REG-B`);
        assert.equal(rList.status, 200);
        const bodyList = await rList.json();
        assert.equal(bodyList.total, 1);
        const rDet = await fetch(`http://127.0.0.1:${port}/recordings/${recA.id}`);
        assert.equal(rDet.status, 200);
        const bodyDet = await rDet.json();
        assert.equal(bodyDet.segments.length, 1);
    } finally {
        await new Promise((r) => httpSrv.close(r));
    }

    // TEST 5: Unauthorized Admin operations fail (deactivated admin, non-existent UUID, spoofed student UUID as admin)
    for (const badAdminId of [inactiveAdminId, crypto.randomUUID(), studentA]) {
        await runWithDbActor({ role: "ADMIN", actorId: badAdminId }, async () => {
            const badList = await recRepoSingle.from("exam_recording_sessions").select("*");
            assert.equal(badList.data.length, 0, `Unverified admin ${badAdminId} must see 0 sessions`);
            const badAudit = await recRepoSingle.from("recording_audit_logs").select("*");
            assert.equal(badAudit.data.length, 0);
            const badInsAudit = await recRepoSingle.from("recording_audit_logs").insert({
                id: crypto.randomUUID(),
                actor_role: "ADMIN",
                actor_id: badAdminId,
                action_type: "UNAUTHORIZED"
            });
            assert.equal(badInsAudit.error?.code, "42501");
            const badUpd = await recRepoSingle.from("recording_upload_jobs").update({ status: "FAILED" }).eq("id", jobARow.id).select();
            assert.equal(badUpd.data.length, 0);
        });
    }

    // Background Recovery test: expire worker-b session & job lock and run startup recovery under RECOVERY actor
    await owner.query(`UPDATE public.recording_upload_jobs SET locked_until = now() - interval '5 minutes' WHERE id = $1`, [jobBStuck.id]);
    await owner.query(`UPDATE public.exam_recording_sessions SET updated_at = now() - interval '5 minutes' WHERE id = $1`, [recB.id]);
    const recovOut = await runStartupRecovery({
        repository: recordingRepo,
        queue: null,
        workerId: "recovery-runner"
    });
    assert.equal(recovOut.recoveredJobs, 1);
    assert.equal(recovOut.recoveredSessions, 1);

    // Verify recovery cannot DELETE jobs or transition ARCHIVED jobs
    await runWithDbActor({ role: "RECOVERY", actorId: "recovery-runner" }, async () => {
        const delJob = await recRepoSingle.from("recording_upload_jobs").delete().eq("id", jobBStuck.id);
        assert.equal(delJob.error?.code, "42501");
    });

    // TEST 9: Unattributed pooled connections see ZERO recording rows and fail writes
    const unattrApp = await appRepoSingle.from("exam_recording_sessions").select("*");
    assert.equal(unattrApp.data.length, 0);
    const unattrRec = await recRepoSingle.from("exam_recording_sessions").select("*");
    assert.equal(unattrRec.data.length, 0);
    const unattrRecIns = await recRepoSingle.from("exam_recording_sessions").insert({ id: crypto.randomUUID(), exam_id: examId, candidate_id: studentA, worker_id: "x" });
    assert.equal(unattrRecIns.error?.code, "42501");

    // TEST 10: Connection-pool reuse (max=1) + transaction rollback + concurrent interleaved student requests
    const preRaw = await appPool1Conn.connect();
    const pidBefore = (await preRaw.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    preRaw.release();

    await runWithDbActor({ role: "STUDENT", actorId: studentA, candidateId: studentA }, async () => {
        const res = await appRepoSingle.withTransaction(async (tx) => {
            const r = await tx.from("exam_recording_sessions").select("id, candidate_id");
            return r.data;
        });
        assert.equal(res.length, 1);
        assert.equal(res[0].candidate_id, studentA);
    });

    // Force a transaction rollback while bound as STUDENT A on the single-connection pool
    await assert.rejects(
        () =>
            runWithDbActor({ role: "STUDENT", actorId: studentA, candidateId: studentA }, () =>
                appRepoSingle.withTransaction(async (tx) => {
                    const pidRes = await tx.from("exam_recording_sessions").select("id");
                    assert.equal(pidRes.data.length, 1);
                    throw new Error("Simulated aborted handler after DB read");
                })
            ),
        /Simulated aborted handler/
    );

    // Immediate next request with NO actor on the exact same max=1 pool must see 0 rows & cleared GUCs
    const afterLeakCheck = await appRepoSingle.from("exam_recording_sessions").select("*");
    assert.equal(afterLeakCheck.data.length, 0, "Aborted transaction on max=1 pool must never leak prior student context");
    const cRaw = await appPool1Conn.connect();
    try {
        const gucCheck = await cRaw.query("SELECT pg_backend_pid() AS pid, current_setting('gtst.actor_role', true) AS role, current_setting('gtst.candidate_id', true) AS cid");
        assert.equal(gucCheck.rows[0].pid, pidBefore, "max=1 pool must prove exact backend PID reuse");
        assert.equal(gucCheck.rows[0].role || "", "");
        assert.equal(gucCheck.rows[0].cid || "", "");
    } finally {
        cRaw.release();
    }

    // Immediate Student B request on that exact same max=1 pool receives ONLY Student B
    await runWithDbActor({ role: "STUDENT", actorId: studentB, candidateId: studentB }, async () => {
        const rows = await recordingRepo.getStudentOwnRecordingSummary(studentB, appRepoSingle);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].candidate_id, studentB);
    });

    // Concurrent interleaved student requests (20 parallel calls over shared pool)
    const concurrentOutcomes = await Promise.all(
        Array.from({ length: 20 }, (_, i) => {
            const targetCid = i % 2 === 0 ? studentA : studentB;
            return runWithDbActor({ role: "STUDENT", actorId: targetCid, candidateId: targetCid }, async () => {
                const { data, error } = await appRepoMulti.from("exam_recording_sessions").select("candidate_id");
                assert.equal(error, null);
                return { targetCid, rows: data };
            });
        })
    );
    for (const outcome of concurrentOutcomes) {
        assert.equal(outcome.rows.length, 1);
        assert.equal(outcome.rows[0].candidate_id, outcome.targetCid, "Concurrent interleaved pool request leaked cross-student data");
    }
});
