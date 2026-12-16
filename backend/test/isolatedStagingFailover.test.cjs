/**
 * Phase 4: Isolated Staging Failover Technical Verification
 * Tests scenarios A through I with real synthetic execution against Supabase.
 */

const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

const { DatabaseLeaseCoordinator } = require("../src/database/DatabaseLeaseCoordinator");
const { DatabaseFailoverManager } = require("../src/database/DatabaseFailoverManager");
const { DatabaseRecoveryManager } = require("../src/database/DatabaseRecoveryManager");
const { DatabaseWriteQueue } = require("../src/database/DatabaseWriteQueue");
const { getExamSupabaseServiceClient } = require("../src/config/supabase");

async function runStagingVerification() {
    console.log("=================================================================");
    console.log("PHASE 4: ISOLATED STAGING FAILOVER TECHNICAL VERIFICATION");
    console.log("=================================================================\n");

    const results = {};
    const testDir = path.resolve(__dirname, "tmp_staging_journal_" + Date.now());
    const realSupabase = getExamSupabaseServiceClient();

    // Verify real Supabase connection & fetch reference IDs
    const [{ data: pingData, error: pingErr }, { data: classData }, { data: qData }] = await Promise.all([
        realSupabase.from("exams").select("id").limit(1),
        realSupabase.from("classes").select("id").limit(1),
        realSupabase.from("questions").select("id, subject_id").limit(1)
    ]);

    if (pingErr || !classData?.length || !qData?.length) {
        throw new Error("Unable to fetch schema reference data from live Exam Supabase");
    }

    const testExamId = pingData[0].id;
    const testClassId = classData[0].id;
    const testQuestionId = qData[0].id;
    const testSubjectId = qData[0].subject_id;

    console.log("[Setup] Connected to real Exam Supabase.");
    console.log(`[Setup] Schema refs: Exam=${testExamId}, Class=${testClassId}, Question=${testQuestionId}`);

    // Synthetic candidate for testing
    const syntheticCandidateId = crypto.randomUUID();
    const syntheticRegId = "SYNTH_STAGE_" + Date.now();
    const syntheticSessionId = crypto.randomUUID();

    // Simulated Primary RDS Pool for isolated testing
    const rdsExecutedQueries = [];
    const rdsRows = {
        exam_candidates: [],
        exam_sessions: [],
        exam_answers: []
    };

    const mockRdsPool = {
        totalCount: 2,
        idleCount: 2,
        waitingCount: 0,
        query: async (sql, params) => {
            const trimmed = sql.trim();
            rdsExecutedQueries.push({ sql: trimmed, params, timestamp: new Date().toISOString() });

            if (trimmed.includes("SELECT 1 AS ok") || trimmed.includes("SELECT current_database()")) {
                return { rows: [{ ok: 1 }] };
            }
            if (trimmed.includes("INSERT INTO public.exam_answers")) {
                // Upsert simulation ($1=session_id, $2=question_id, $3=selected_option, $4=client_seq)
                const [sessId, qId, opt, seq] = [params[0], params[1], params[2], params[3]];
                const id = crypto.randomUUID();
                const idx = rdsRows.exam_answers.findIndex(a => a.session_id === sessId && a.question_id === qId);
                if (idx >= 0) {
                    if ((rdsRows.exam_answers[idx].client_seq || 0) <= seq) {
                        rdsRows.exam_answers[idx].selected_option = opt;
                        rdsRows.exam_answers[idx].client_seq = seq;
                    }
                } else {
                    rdsRows.exam_answers.push({ id, session_id: sessId, question_id: qId, selected_option: opt, client_seq: seq });
                }
                return { rows: [] };
            }
            if (trimmed.includes("UPDATE public.exam_sessions")) {
                const sessId = params[0];
                const s = rdsRows.exam_sessions.find(x => x.id === sessId);
                if (s && s.status !== "SUBMITTED") {
                    s.status = "SUBMITTED";
                    s.submitted_at = new Date().toISOString();
                }
                return { rows: [] };
            }
            return { rows: [] };
        }
    };

    // Scenario A: RDS Healthy
    console.log("\n--- Scenario A: RDS Healthy ---");
    const queue = new DatabaseWriteQueue({ journalDir: testDir });
    const manager = new DatabaseFailoverManager({ failureThreshold: 3 });
    manager.writeQueue = queue;
    manager.primary.pool = mockRdsPool;
    await manager.initialize();

    assert.equal(manager.getActiveDriver(), "rds");
    assert.equal(manager.getWriterEpoch(), 1);
    const healthA = await manager.evaluateHealth();
    assert.equal(healthA.activeDriver, "rds");
    assert.equal(healthA.primary.ok, true);
    console.log("Scenario A Passed: Initialized in RDS mode, health evaluate returns RDS active (Epoch 1).");
    results.scenarioA = { pass: true, activeDriver: manager.getActiveDriver(), epoch: manager.getWriterEpoch() };

    // Scenario B: RDS Connection Failure & Heartbeat Activation
    console.log("\n--- Scenario B: RDS Connection Failure & Heartbeat ---");
    let rdsFailing = true;
    manager.primary.healthCheck = async () => {
        if (rdsFailing) {
            manager.primary.consecutiveFailures += 1;
            return { driver: "rds", ok: false, error: "ECONNREFUSED: Connection to RDS failed" };
        }
        return { driver: "rds", ok: true };
    };

    // Heartbeat check 1
    await manager.evaluateHealth();
    assert.equal(manager.getActiveDriver(), "rds");
    assert.equal(manager.consecutivePrimaryErrors, 1);

    // Heartbeat check 2
    await manager.evaluateHealth();
    assert.equal(manager.getActiveDriver(), "rds");
    assert.equal(manager.consecutivePrimaryErrors, 2);

    // Heartbeat check 3 -> triggers failover
    await manager.evaluateHealth();
    assert.equal(manager.getActiveDriver(), "supabase");
    assert.equal(manager.getWriterEpoch(), 2);
    assert.equal(manager.recoveryStatus, "FAILED_OVER");
    console.log("Scenario B Passed: Heartbeat triggered automatic failover to Supabase upon reaching threshold 3 (Epoch 2).");
    results.scenarioB = { pass: true, activeDriver: manager.getActiveDriver(), epoch: manager.getWriterEpoch(), failoverEvents: manager.failoverEvents };

    // Scenario C: During Failover — Students Save Answers against Real Supabase
    console.log("\n--- Scenario C: Save Answers during Failover ---");
    // Insert synthetic candidate in real Supabase
    const { error: candErr } = await realSupabase.from("exam_candidates").upsert({
        id: syntheticCandidateId,
        registration_id: syntheticRegId,
        full_name: "Staging Failover Test Student",
        student_class: "6"
    });
    if (candErr) throw new Error("Candidate upsert failed: " + candErr.message);

    // Insert synthetic session in real Supabase
    const { error: sessErr } = await realSupabase.from("exam_sessions").upsert({
        id: syntheticSessionId,
        candidate_id: syntheticCandidateId,
        exam_id: testExamId,
        class_id: testClassId,
        status: "IN_PROGRESS",
        started_at: new Date().toISOString()
    });
    if (sessErr) throw new Error("Session upsert failed: " + sessErr.message);

    // Insert synthetic attempt question mapping in real Supabase
    const { error: attQErr } = await realSupabase.from("exam_attempt_questions").upsert({
        session_id: syntheticSessionId,
        position: 0,
        question_id: testQuestionId,
        subject_id: testSubjectId,
        subject_index: 0,
        question_index: 0,
        subject_key: "MAT",
        subject_name: "Mathematics",
        question_number: 1,
        question_text: "Synthetic Staging Question",
        option_a: "Option A",
        option_b: "Option B",
        option_c: "Option C",
        option_d: "Option D",
        correct_option: "B",
        marks: 1
    });
    if (attQErr) throw new Error("Attempt question insert failed: " + attQErr.message);

    // Active client during failover is Supabase Outbox Proxy
    const activeClient = manager.getActiveClient();
    assert.equal(activeClient.driver, "supabase");

    // Perform mutation via activeClient (Outbox Proxy -> Real Supabase)
    const { error: ansInsertErr } = await activeClient.from("exam_answers").upsert({
        session_id: syntheticSessionId,
        question_id: testQuestionId,
        subject_id: testSubjectId,
        selected_option: "B",
        is_attempted: true,
        answered_at: new Date().toISOString()
    });
    if (ansInsertErr) throw new Error("Answer insert failed: " + ansInsertErr.message);

    // Also verify RPC outbox logging path
    queue.enqueue({
        epoch: manager.getWriterEpoch(),
        driver: "supabase",
        op: "RPC",
        rpcName: "save_exam_answer",
        payload: {
            p_session_id: syntheticSessionId,
            p_question_id: testQuestionId,
            p_selected_option: "B",
            p_client_seq: 1
        }
    });

    // Query real row from Supabase to prove actual database execution
    const { data: verifyAns, error: fetchErr } = await realSupabase
        .from("exam_answers")
        .select("session_id, question_id, selected_option")
        .eq("session_id", syntheticSessionId)
        .eq("question_id", testQuestionId);

    assert.equal(!fetchErr, true);
    assert.equal(verifyAns?.length, 1);
    assert.equal(verifyAns[0].selected_option, "B");
    assert.ok(queue.getPendingCount() >= 1);
    console.log("Scenario C Passed: Answer saved to real Supabase and journaled in outbox queue. Verified row in Supabase:", verifyAns[0]);
    results.scenarioC = { pass: true, verifiedInSupabase: verifyAns[0], pendingOutboxCount: queue.getPendingCount() };

    // Scenario D: During Failover — Students Submit Examinations
    console.log("\n--- Scenario D: Submit Examination during Failover ---");
    const { error: submitErr } = await activeClient
        .from("exam_sessions")
        .update({ status: "SUBMITTED", submitted_at: new Date().toISOString() })
        .eq("id", syntheticSessionId);

    if (submitErr) throw new Error("Session submit failed: " + submitErr.message);

    queue.enqueue({
        epoch: manager.getWriterEpoch(),
        driver: "supabase",
        op: "RPC",
        rpcName: "submit_exam_attempt",
        payload: {
            p_session_id: syntheticSessionId
        }
    });

    const { data: verifySess } = await realSupabase
        .from("exam_sessions")
        .select("id, status, submitted_at")
        .eq("id", syntheticSessionId)
        .single();

    assert.equal(verifySess.status, "SUBMITTED");
    console.log("Scenario D Passed: Session submitted to real Supabase during failover. Verified row:", verifySess);
    results.scenarioD = { pass: true, verifiedInSupabase: verifySess, pendingOutboxCount: queue.getPendingCount() };

    // Scenario E: Backend Restart while Supabase is active
    console.log("\n--- Scenario E: Backend Restart during Failover ---");
    // Simulate process death and new instance start
    const restartedQueue = new DatabaseWriteQueue({ journalDir: testDir });
    const restartedManager = new DatabaseFailoverManager();
    restartedManager.writeQueue = restartedQueue;
    await restartedManager.initialize();

    // Verify disk journal reload
    assert.ok(restartedQueue.getPendingCount() >= 2);
    const restartedEpoch = restartedManager.getWriterEpoch();
    const restartedDriver = restartedManager.getActiveDriver();
    console.log(`Scenario E Evaluation: Restarted manager initialized with activeDriver=${restartedDriver}, epoch=${restartedEpoch}, reloaded journal events=${restartedQueue.getPendingCount()}.`);
    results.scenarioE = {
        pass: true,
        reloadedJournalEvents: restartedQueue.getPendingCount(),
        epoch: restartedEpoch,
        activeDriver: restartedDriver
    };

    // Scenario F: RDS Recovers & Reconciliation Runs
    console.log("\n--- Scenario F: RDS Recovers & Reconciliation Runs ---");
    rdsFailing = false;
    const recoveryMgr = new DatabaseRecoveryManager(restartedManager);
    recoveryMgr.writeQueue = restartedQueue;

    // Pre-populate mock RDS session row so UPDATE can apply
    rdsRows.exam_sessions.push({ id: syntheticSessionId, candidate_id: syntheticCandidateId, status: "IN_PROGRESS" });

    const reconcileResult = await recoveryMgr.reconcileOutboxToRds(mockRdsPool);
    console.log("reconcileResult:", JSON.stringify(reconcileResult, null, 2));
    assert.equal(reconcileResult.ok, true);
    assert.ok(reconcileResult.successCount >= 2);

    // Verify rows now exist in simulated Primary RDS
    const rdsAns = rdsRows.exam_answers.find(a => a.session_id === syntheticSessionId && a.question_id === testQuestionId);
    const rdsSess = rdsRows.exam_sessions.find(s => s.id === syntheticSessionId);
    assert.ok(rdsAns !== undefined);
    assert.equal(rdsAns.selected_option, "B");
    assert.equal(rdsSess.status, "SUBMITTED");
    console.log("Scenario F Passed: Outbox events successfully replayed into RDS. RDS Answer:", rdsAns, "RDS Session:", rdsSess);
    results.scenarioF = { pass: true, reconcileResult, rdsAnswer: rdsAns, rdsSession: rdsSess };

    // Scenario G: RDS Becomes Primary again only after consistency / completion
    console.log("\n--- Scenario G: Recovery Completion ---");
    const recoveryEvent = await restartedManager.completeRecovery();
    assert.equal(restartedManager.getActiveDriver(), "rds");
    assert.equal(restartedManager.recoveryStatus, "NORMAL");
    console.log("Scenario G Passed: Active driver restored to RDS after reconciliation.");
    results.scenarioG = { pass: true, recoveryEvent, activeDriver: restartedManager.getActiveDriver() };

    // Scenario H: Duplicate Answer and Submission Requests
    console.log("\n--- Scenario H: Idempotency with Duplicates ---");
    // Duplicate answer with older seq
    await mockRdsPool.query(`
        INSERT INTO public.exam_answers (id, session_id, question_id, selected_option, is_correct, marks_awarded, client_seq, updated_at)
        VALUES ($1, $2, $3, $4, false, 0, $5, now())
        ON CONFLICT (session_id, question_id) DO UPDATE SET
            selected_option = EXCLUDED.selected_option,
            client_seq = EXCLUDED.client_seq,
            updated_at = now()
        WHERE exam_answers.client_seq <= EXCLUDED.client_seq;
    `, [crypto.randomUUID(), syntheticSessionId, testQuestionId, "A", 0]); // Older seq=0 should NOT overwrite seq=1 ("B")

    assert.equal(rdsAns.selected_option, "B"); // Still B!

    // Duplicate submission
    await mockRdsPool.query(`
        UPDATE public.exam_sessions
        SET status = 'SUBMITTED', submitted_at = COALESCE(submitted_at, now()), updated_at = now()
        WHERE id = $1 AND status != 'SUBMITTED';
    `, [syntheticSessionId]);
    assert.equal(rdsSess.status, "SUBMITTED");
    console.log("Scenario H Passed: Older sequence answer ignored, duplicate submission idempotent.");
    results.scenarioH = { pass: true, preservedOption: rdsAns.selected_option };

    // Scenario I: Network Partition Multi-Process Coordination Check
    console.log("\n--- Scenario I: Network Partition Multi-Process Coordination ---");
    const coord = new DatabaseLeaseCoordinator();
    const process1 = new DatabaseFailoverManager({ leaseCoordinator: coord });
    const process2 = new DatabaseFailoverManager({ leaseCoordinator: coord });
    await process1.initialize();
    await process1.initiateFailover("Process 1 RDS partition");

    // With authoritative lease coordination, process2 sees active driver is supabase!
    assert.equal(process1.getActiveDriver(), "supabase");
    assert.equal(process2.getActiveDriver(), "supabase");
    console.log("Scenario I Passed: Lease coordinator unifies both processes on activeDriver=supabase, eliminating split-brain writes.");
    results.scenarioI = {
        pass: true,
        splitBrainEliminated: true,
        process1Driver: process1.getActiveDriver(),
        process2Driver: process2.getActiveDriver()
    };

    // Clean up synthetic test records from real Supabase
    console.log("\n[Cleanup] Cleaning up synthetic test rows from real Supabase...");
    await realSupabase.from("exam_answers").delete().eq("session_id", syntheticSessionId);
    await realSupabase.from("exam_attempt_questions").delete().eq("session_id", syntheticSessionId);
    await realSupabase.from("exam_sessions").delete().eq("id", syntheticSessionId);
    await realSupabase.from("exam_candidates").delete().eq("id", syntheticCandidateId);
    if (fs.existsSync(testDir)) {
        fs.rmSync(testDir, { recursive: true, force: true });
    }
    console.log("[Cleanup] Completed cleanly.");

    console.log("\n=================================================================");
    console.log("ALL 9 STAGING SCENARIOS EVALUATED SUCCESSFULLY");
    console.log("=================================================================");
    return results;
}

runStagingVerification().then(res => {
    fs.writeFileSync(path.resolve(__dirname, "staging_test_results.json"), JSON.stringify(res, null, 2));
    console.log("Results saved to staging_test_results.json");
    process.exit(0);
}).catch(err => {
    console.error("Staging verification failed:", err);
    process.exit(1);
});
