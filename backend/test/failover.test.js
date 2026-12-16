const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");

const { DatabaseFailoverManager } = require("../src/database/DatabaseFailoverManager");
const { DatabaseRecoveryManager } = require("../src/database/DatabaseRecoveryManager");
const { DatabaseWriteQueue } = require("../src/database/DatabaseWriteQueue");

test("Failover Manager: initializes in RDS mode and bumps epoch upon failover", async () => {
    const testDir = path.resolve(__dirname, "tmp_journal_" + Date.now());
    const queue = new DatabaseWriteQueue({ journalDir: testDir });

    const manager = new DatabaseFailoverManager({ failureThreshold: 2 });
    manager.writeQueue = queue;

    assert.equal(manager.getActiveDriver(), "rds");
    assert.equal(manager.getWriterEpoch(), 1);

    // Trigger failover
    const failoverEvent = await manager.initiateFailover("Test simulated RDS network partition");
    assert.equal(manager.getActiveDriver(), "supabase");
    assert.equal(manager.getWriterEpoch(), 2);
    assert.equal(failoverEvent.from, "rds");
    assert.equal(failoverEvent.to, "supabase");

    // Second failover call while already on supabase should be a no-op
    await manager.initiateFailover("Redundant trigger");
    assert.equal(manager.getWriterEpoch(), 2);

    // Trigger recovery
    const recoveryEvent = await manager.completeRecovery();
    assert.equal(manager.getActiveDriver(), "rds");
    assert.equal(manager.getWriterEpoch(), 3);
    assert.equal(recoveryEvent.from, "supabase");
    assert.equal(recoveryEvent.to, "rds");

    // Clean up tmp test dir
    if (fs.existsSync(testDir)) {
        fs.rmSync(testDir, { recursive: true, force: true });
    }
});

test("Durable Write Queue: enqueues mutating outbox operations and compacts journal", async () => {
    const testDir = path.resolve(__dirname, "tmp_journal_" + Date.now());
    const queue = new DatabaseWriteQueue({ journalDir: testDir });

    const op1 = queue.enqueue({
        epoch: 2,
        driver: "supabase",
        op: "RPC",
        rpcName: "save_exam_answer",
        payload: {
            p_session_id: crypto.randomUUID(),
            p_question_id: crypto.randomUUID(),
            p_selected_option: "B",
            p_client_seq: 1
        }
    });

    const op2 = queue.enqueue({
        epoch: 2,
        driver: "supabase",
        op: "RPC",
        rpcName: "submit_exam_attempt",
        payload: {
            p_session_id: crypto.randomUUID()
        }
    });

    assert.equal(queue.getPendingCount(), 2);

    // Verify written to disk file
    const journalContent = fs.readFileSync(queue.journalFile, "utf8");
    assert.ok(journalContent.includes(op1.id));
    assert.ok(journalContent.includes(op2.id));

    // Mark op1 replayed and compact
    queue.markReplayed(op1.id);
    assert.equal(queue.getPendingCount(), 1);

    queue.compact();
    assert.equal(queue.getPendingCount(), 1);

    const reloaded = new DatabaseWriteQueue({ journalDir: testDir });
    assert.equal(reloaded.getPendingCount(), 1);

    // Clean up
    if (fs.existsSync(testDir)) {
        fs.rmSync(testDir, { recursive: true, force: true });
    }
});

test("Recovery Manager: reconciles outbox answers into mock pool without overwriting submissions", async () => {
    const testDir = path.resolve(__dirname, "tmp_journal_" + Date.now());
    const queue = new DatabaseWriteQueue({ journalDir: testDir });
    const manager = new DatabaseFailoverManager();
    manager.writeQueue = queue;

    const recoveryMgr = new DatabaseRecoveryManager(manager);
    recoveryMgr.writeQueue = queue;

    const sessionId = crypto.randomUUID();
    const questionId = crypto.randomUUID();

    queue.enqueue({
        epoch: 2,
        driver: "supabase",
        op: "RPC",
        rpcName: "save_exam_answer",
        payload: {
            p_session_id: sessionId,
            p_question_id: questionId,
            p_selected_option: "C",
            p_client_seq: 3
        }
    });

    queue.enqueue({
        epoch: 2,
        driver: "supabase",
        op: "RPC",
        rpcName: "submit_exam_attempt",
        payload: {
            p_session_id: sessionId
        }
    });

    const queriesExecuted = [];
    const mockRdsPool = {
        query: async (sql, params) => {
            queriesExecuted.push({ sql: sql.trim(), params });
            return { rows: [] };
        }
    };

    const res = await recoveryMgr.reconcileOutboxToRds(mockRdsPool);
    assert.equal(res.ok, true);
    assert.equal(res.totalProcessed, 2);
    assert.equal(res.successCount, 2);
    assert.equal(queriesExecuted.length, 2);

    assert.ok(queriesExecuted[0].sql.includes("INSERT INTO public.exam_answers"));
    assert.equal(queriesExecuted[0].params[0], sessionId);
    assert.equal(queriesExecuted[0].params[1], questionId);
    assert.equal(queriesExecuted[0].params[2], "C");
    assert.equal(queriesExecuted[0].params[3], 3);

    assert.ok(queriesExecuted[1].sql.includes("UPDATE public.exam_sessions"));
    assert.equal(queriesExecuted[1].params[0], sessionId);

    // All should now be marked replayed
    assert.equal(queue.getPendingCount(), 0);

    // Clean up
    if (fs.existsSync(testDir)) {
        fs.rmSync(testDir, { recursive: true, force: true });
    }
});

const { createMemorySupabase } = require("./helpers/memorySupabase");
const { listCandidates } = require("../src/controllers/admin.controller");

test("listCandidates: shows historical exam sessions and student presence even when activeExam is null", async () => {
    const candId1 = crypto.randomUUID();
    const candId2 = crypto.randomUUID();
    const pastExamId = crypto.randomUUID();

    const mockDb = createMemorySupabase({
        exam_candidates: [
            { id: candId1, registration_id: "GTST001", full_name: "Student One", student_class: "6", hall_ticket_number: "HT001", created_at: new Date().toISOString() },
            { id: candId2, registration_id: "GTST002", full_name: "Student Two", student_class: "6", hall_ticket_number: "HT002", created_at: new Date().toISOString() }
        ],
        exams: [
            { id: pastExamId, exam_code: "EXAM-PAST", exam_name: "GTST+ MOCK-2 (PAST)", status: "INACTIVE", seconds_per_question: 60, created_at: new Date().toISOString() }
        ],
        classes: [],
        exam_sessions: [
            { id: crypto.randomUUID(), candidate_id: candId1, exam_id: pastExamId, status: "SUBMITTED", started_at: new Date(Date.now() - 3600000).toISOString(), submitted_at: new Date().toISOString(), total_score: 28, max_score: 30, created_at: new Date().toISOString() }
        ],
        student_presence: [
            { candidate_id: candId1, stage: "COMPLETED", updated_at: new Date().toISOString() },
            { candidate_id: candId2, stage: "LOGGED_IN", updated_at: new Date().toISOString() }
        ]
    });

    const configPath = path.join(__dirname, "..", "src", "config", "examSupabase.js");
    require.cache[configPath] = { id: configPath, filename: configPath, loaded: true, exports: mockDb };

    const sharedPath = path.join(__dirname, "..", "src", "controllers", "_examShared.js");
    delete require.cache[sharedPath];

    const controllerPath = path.join(__dirname, "..", "src", "controllers", "admin.controller.js");
    delete require.cache[controllerPath];
    const { listCandidates: freshListCandidates } = require(controllerPath);

    const req = { query: { page: "1", limit: "10" } };
    let jsonResult = null;
    const res = {
        json: (val) => { jsonResult = val; return res; },
        status: () => res
    };

    await freshListCandidates(req, res);

    assert.equal(jsonResult.success, true);
    assert.equal(jsonResult.candidates.length, 2);

    const c1 = jsonResult.candidates.find(c => c.id === candId1);
    const c2 = jsonResult.candidates.find(c => c.id === candId2);

    // Candidate 1 should have historical session and exam details populated!
    assert.ok(c1.session !== null);
    assert.equal(c1.session.status, "SUBMITTED");
    assert.equal(c1.session.exam.exam_name, "GTST+ MOCK-2 (PAST)");
    assert.equal(c1.presence.stage, "COMPLETED");

    // Candidate 2 should have presence populated even with no active exam!
    assert.equal(c2.presence.stage, "LOGGED_IN");
});
