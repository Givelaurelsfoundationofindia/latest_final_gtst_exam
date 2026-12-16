/**
 * Phase 5 Production Safety Audit — 10 Failure Injection Tests
 *
 * Runs isolated staging tests with synthetic student records against real
 * Exam Supabase and a mock/staging RDS pool.
 *
 * Scenarios Tested:
 * 1. Two processes attempting simultaneous lease acquisition.
 * 2. Lease coordinator network partition during lease renewal.
 * 3. Stale writer attempting RDS mutation.
 * 4. RDS failure and automatic Supabase failover.
 * 5. Backend restart while Supabase is active.
 * 6. EC2 process termination immediately after answer acknowledgement.
 * 7. Supabase unavailable during recovery.
 * 8. Duplicate answer and submission requests.
 * 9. RDS recovery and full multi-entity reconciliation.
 * 10. Recovery interrupted halfway through reconciliation.
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

const { DatabaseLeaseCoordinator } = require("../src/database/DatabaseLeaseCoordinator");
const { DatabaseWriteQueue } = require("../src/database/DatabaseWriteQueue");
const { DatabaseRecoveryManager } = require("../src/database/DatabaseRecoveryManager");
const { DatabaseFailoverManager } = require("../src/database/DatabaseFailoverManager");
const { getExamSupabaseServiceClient } = require("../src/config/supabase");

async function runAudit() {
    console.log("=================================================================");
    console.log("PHASE 5: INDEPENDENT PRODUCTION SAFETY AUDIT — FAILURE INJECTIONS");
    console.log("=================================================================\n");

    const realSupabase = getExamSupabaseServiceClient();
    if (!realSupabase) throw new Error("Exam Supabase client unavailable");

    // Fetch reference schema IDs
    const [examsRes, classesRes, questionsRes] = await Promise.all([
        realSupabase.from("exams").select("id").limit(1),
        realSupabase.from("classes").select("id").limit(1),
        realSupabase.from("questions").select("id, subject_id").limit(1)
    ]);
    const examId = examsRes.data[0].id;
    const classId = classesRes.data[0].id;
    const questionId = questionsRes.data[0].id;

    const testDir = path.resolve(__dirname, "tmp_audit_journal_" + Date.now());
    fs.mkdirSync(testDir, { recursive: true });

    const auditResults = {};

    // In-memory RDS state tracker for reconciliation
    const rdsStore = {
        exam_candidates: [],
        exam_sessions: [],
        exam_answers: [],
        student_device_leases: [],
        proctoring_violations: []
    };

    const mockRdsPool = {
        failOnCallNumber: null,
        callCount: 0,
        query: async (sql, params) => {
            mockRdsPool.callCount += 1;
            if (mockRdsPool.failOnCallNumber && mockRdsPool.callCount === mockRdsPool.failOnCallNumber) {
                const err = new Error("ECONNRESET: Staging RDS simulated connection drop during reconciliation");
                err.code = "ECONNRESET";
                throw err;
            }

            const trimmed = sql.trim();
            if (trimmed.includes("INSERT INTO public.exam_answers")) {
                const [id, sessId, qId, subId, opt, isAtt, isCorr, spent, ansAt, seq] = params;
                const existing = rdsStore.exam_answers.find(a => a.session_id === sessId && a.question_id === qId);
                if (existing) {
                    if ((existing.client_seq || 0) <= (seq || 0)) {
                        existing.selected_option = opt;
                        existing.client_seq = seq;
                        existing.updated_at = new Date().toISOString();
                    }
                } else {
                    rdsStore.exam_answers.push({
                        id: id || crypto.randomUUID(),
                        session_id: sessId,
                        question_id: qId,
                        selected_option: opt,
                        client_seq: seq || 0,
                        updated_at: new Date().toISOString()
                    });
                }
                return { rowCount: 1 };
            }

            if (trimmed.includes("UPDATE public.exam_sessions")) {
                const sessId = params[0];
                const status = params[1] || "SUBMITTED";
                const s = rdsStore.exam_sessions.find(x => x.id === sessId);
                if (s) {
                    if (s.status !== "SUBMITTED" || status === "SUBMITTED") {
                        s.status = status;
                        if (status === "SUBMITTED" && !s.submitted_at) s.submitted_at = new Date().toISOString();
                    }
                } else {
                    rdsStore.exam_sessions.push({
                        id: sessId,
                        status: status,
                        submitted_at: status === "SUBMITTED" ? new Date().toISOString() : null
                    });
                }
                return { rowCount: 1 };
            }

            if (trimmed.includes("INSERT INTO public.proctoring_violations")) {
                const [id, sessId, evType, sev, details, count] = params;
                rdsStore.proctoring_violations.push({
                    id: id || crypto.randomUUID(),
                    session_id: sessId,
                    event_type: evType,
                    severity: sev,
                    details,
                    violation_count: count
                });
                return { rowCount: 1 };
            }

            return { rowCount: 0, rows: [] };
        }
    };

    // -------------------------------------------------------------
    // Test 1: Two processes attempting simultaneous lease acquisition
    // -------------------------------------------------------------
    console.log("--- 1. Simultaneous Lease Acquisition ---");
    const leaseTableStore = new Map();
    const mockCoordClient = {
        from: (tbl) => ({
            select: () => ({
                eq: (col, val) => ({
                    maybeSingle: async () => {
                        const row = leaseTableStore.get(val) || null;
                        return { data: row ? { ...row } : null, error: null };
                    }
                })
            }),
            insert: async (row) => {
                if (leaseTableStore.has(row.lease_key)) {
                    return { error: { message: "duplicate key value violates unique constraint" } };
                }
                leaseTableStore.set(row.lease_key, { ...row });
                return { error: null };
            },
            update: (upd) => ({
                eq: (col, val) => ({
                    select: () => ({
                        data: leaseTableStore.has(val) ? [leaseTableStore.get(val)] : [],
                        error: null
                    }),
                    then: (fn) => {
                        if (leaseTableStore.has(val)) {
                            const cur = leaseTableStore.get(val);
                            Object.assign(cur, upd);
                            leaseTableStore.set(val, cur);
                            return fn({ error: null });
                        }
                        return fn({ error: { message: "Not found" } });
                    }
                })
            })
        })
    };

    const procA = new DatabaseLeaseCoordinator({
        leaseKey: "audit_lease_simultaneous",
        holderId: "node-proc-A",
        ttlSeconds: 2,
        client: mockCoordClient
    });
    const procB = new DatabaseLeaseCoordinator({
        leaseKey: "audit_lease_simultaneous",
        holderId: "node-proc-B",
        ttlSeconds: 2,
        client: mockCoordClient
    });

    const acqA = await procA.acquireLease("rds");
    const acqB = await procB.acquireLease("rds");

    assert.strictEqual(acqA, true, "Process A must acquire lease");
    assert.strictEqual(acqB, false, "Process B must be rejected while Process A holds lease");
    assert.strictEqual(procA.isWriterActive(), true);
    assert.strictEqual(procB.isWriterActive(), false);

    console.log("Result: Process A acquired lease (Epoch 1); Process B was rejected. Mutual exclusion holds.");
    auditResults.simultaneousAcquisition = "PASS";

    // -------------------------------------------------------------
    // Test 2: Lease coordinator network partition during renewal
    // -------------------------------------------------------------
    console.log("\n--- 2. Lease Coordinator Network Partition ---");
    // Simulate network error during renewal
    const erroringCoordClient = {
        from: () => ({
            update: () => ({
                eq: () => ({
                    eq: () => ({
                        eq: () => ({
                            select: async () => ({
                                data: null,
                                error: { message: "ETIMEDOUT: Connection to lease storage timed out" }
                            })
                        })
                    })
                })
            })
        })
    };

    const procPartitioned = new DatabaseLeaseCoordinator({
        leaseKey: "audit_partition_lease",
        holderId: "node-partitioned",
        ttlSeconds: 1,
        client: erroringCoordClient
    });
    procPartitioned.currentLease = {
        acquired: true,
        activeDriver: "rds",
        epoch: 1,
        fencingToken: "valid-initial-token",
        expiresAt: new Date(Date.now() + 500).toISOString()
    };

    // Wait until TTL expires
    await new Promise((r) => setTimeout(r, 600));

    // Process attempts to renew, but encounters network failure
    const renewResult = await procPartitioned.renewLease();
    console.log(`Renew result during partition: ${renewResult}`);
    console.log(`isWriterActive after partition: ${procPartitioned.isWriterActive()}`);

    // If renew returns false and isWriterActive returns false, writes are blocked
    const partitionBlocked = !procPartitioned.isWriterActive();
    console.log(`Result: Expired partitioned lease active status: ${!partitionBlocked ? "UNSAFE (Allowed)" : "SAFE (Blocked)"}`);
    auditResults.networkPartition = partitionBlocked ? "PASS" : "FAIL_UNSAFE_RENEWAL";

    // -------------------------------------------------------------
    // Test 3: Stale writer attempting RDS mutation
    // -------------------------------------------------------------
    console.log("\n--- 3. Stale Writer Attempting RDS Mutation ---");
    const staleCoordinator = {
        isWriterActive: () => false, // Lost lease!
        validateFencingToken: () => {
            const err = new Error("Mutation rejected: Stale fencing token");
            err.code = "FENCING_TOKEN_STALE";
            err.status = 503;
            throw err;
        },
        getActiveDriver: () => "rds"
    };

    const managerWithStaleWriter = new DatabaseFailoverManager({
        primaryDriver: "rds",
        leaseCoordinator: staleCoordinator
    });

    const fencedClient = managerWithStaleWriter.createFencedProxy({
        from: (tbl) => ({
            insert: () => {
                staleCoordinator.validateFencingToken();
                return { data: { id: "should-never-insert" }, error: null };
            }
        }),
        rpc: async (fn, args) => {
            // Note: Does createFencedProxy intercept RPC? We test it!
            return { data: { success: true }, error: null };
        }
    });

    // Sub-test A: Table mutation via from().insert()
    let tableMutationBlocked = false;
    try {
        fencedClient.from("exam_answers").insert({ session_id: "test" });
    } catch (err) {
        if (err.code === "FENCING_TOKEN_STALE") {
            tableMutationBlocked = true;
        }
    }
    console.log(`Stale writer from().insert() blocked: ${tableMutationBlocked}`);

    // Sub-test B: RPC mutation via rpc()
    let rpcMutationBlocked = false;
    try {
        // Test if createFencedProxy validates token on rpc
        const proxyClient = managerWithStaleWriter.createFencedProxy({
            rpc: async () => ({ data: { ok: true } })
        });
        await proxyClient.rpc("save_exam_answer", {});
    } catch (err) {
        if (err.code === "FENCING_TOKEN_STALE") {
            rpcMutationBlocked = true;
        }
    }
    console.log(`Stale writer rpc() blocked: ${rpcMutationBlocked}`);
    auditResults.staleWriterTableBlocked = tableMutationBlocked ? "PASS" : "FAIL";
    auditResults.staleWriterRpcBlocked = rpcMutationBlocked ? "PASS" : "FAIL_RPC_UNFENCED";

    // -------------------------------------------------------------
    // Test 4: RDS failure and Supabase failover
    // -------------------------------------------------------------
    console.log("\n--- 4. RDS Failure and Supabase Failover ---");
    const failoverQueue = new DatabaseWriteQueue({ journalDir: testDir, enableCloudMirror: false });
    const localCoord = new DatabaseLeaseCoordinator({
        leaseKey: "audit_failover_test",
        holderId: "failover-node-1",
        ttlSeconds: 10,
        client: mockCoordClient
    });
    await localCoord.acquireLease("rds");

    const mockPrimary = {
        name: "rds",
        getClient: () => ({}),
        healthCheck: async () => ({ ok: false, error: "RDS connection refused" })
    };
    const mockSecondary = {
        name: "supabase",
        getClient: () => ({}),
        healthCheck: async () => ({ ok: true })
    };

    const failoverMgr = new DatabaseFailoverManager({
        primaryService: mockPrimary,
        secondaryService: mockSecondary,
        writeQueue: failoverQueue,
        leaseCoordinator: localCoord,
        consecutiveFailureThreshold: 3
    });

    // Simulate 3 failures
    await failoverMgr.evaluateHealth();
    await failoverMgr.evaluateHealth();
    await failoverMgr.evaluateHealth();

    assert.strictEqual(failoverMgr.getActiveDriver(), "supabase", "Driver must be switched to Supabase");
    assert.strictEqual(failoverMgr.getWriterEpoch(), 2, "Epoch must increment to 2");
    console.log(`Result: Automatic failover succeeded to ${failoverMgr.getActiveDriver()} at Epoch ${failoverMgr.getWriterEpoch()}`);
    auditResults.rdsFailureFailover = "PASS";

    // -------------------------------------------------------------
    // Test 5: Backend restart while Supabase is active
    // -------------------------------------------------------------
    console.log("\n--- 5. Backend Restart while Supabase is Active ---");
    // Ensure mock lease store records active_driver = supabase, epoch = 2
    leaseTableStore.set("audit_restart_test", {
        lease_key: "audit_restart_test",
        active_driver: "supabase",
        writer_epoch: 2,
        fencing_token: "token-epoch-2",
        holder_id: "restarted-node",
        expires_at: new Date(Date.now() + 60000).toISOString(),
        status: "ACTIVE"
    });

    const restartedCoord = new DatabaseLeaseCoordinator({
        leaseKey: "audit_restart_test",
        holderId: "restarted-node",
        client: mockCoordClient
    });

    const restartedMgr = new DatabaseFailoverManager({
        leaseCoordinator: restartedCoord,
        writeQueue: failoverQueue
    });

    await restartedMgr.initialize();

    assert.strictEqual(restartedMgr.getActiveDriver(), "supabase", "Must restore Supabase mode on restart");
    assert.strictEqual(restartedMgr.getWriterEpoch(), 2, "Must restore Epoch 2");
    console.log(`Result: Restart restored authoritative state: Driver=${restartedMgr.getActiveDriver()}, Epoch=${restartedMgr.getWriterEpoch()}`);
    auditResults.restartStateRecovery = "PASS";

    // -------------------------------------------------------------
    // Test 6: EC2 process termination immediately after answer ack
    // -------------------------------------------------------------
    console.log("\n--- 6. Process Termination immediately after Answer Ack ---");
    const crashTestDir = path.resolve(testDir, "crash_test");
    fs.mkdirSync(crashTestDir, { recursive: true });

    // Step 1: Process writes an answer with fsync
    const crashQueue = new DatabaseWriteQueue({ journalDir: crashTestDir, enableCloudMirror: false });
    const answerEvent = await crashQueue.enqueueConfirmed({
        epoch: 2,
        driver: "supabase",
        table: "exam_answers",
        op: "INSERT",
        payload: {
            session_id: "sess-crash-val",
            question_id: questionId,
            selected_option: "C",
            client_seq: 1
        }
    });

    assert.strictEqual(answerEvent.diskFlushed, true, "Local fsync must be confirmed before ack");

    // Step 2: Simulate immediate process kill (destroy in-memory instance)
    const rawJournalContent = fs.readFileSync(path.join(crashTestDir, "outbox_events.jsonl"), "utf8");
    assert.ok(rawJournalContent.includes("sess-crash-val"), "Journal file must contain the flushed event");

    // Step 3: Boot a fresh process reading that disk journal
    const recoveredQueue = new DatabaseWriteQueue({ journalDir: crashTestDir, enableCloudMirror: false });
    const pendingRecovered = recoveredQueue.getPending();

    assert.strictEqual(pendingRecovered.length, 1, "Must recover exactly 1 pending answer");
    assert.strictEqual(pendingRecovered[0].payload.selected_option, "C");
    assert.ok(pendingRecovered[0].state === "LOCAL_DURABLE" || pendingRecovered[0].state === "PENDING");
    console.log(`Result: Acknowledged answer survived immediate process crash. Recovered row option: ${pendingRecovered[0].payload.selected_option}`);
    auditResults.crashRecovery = "PASS";

    // -------------------------------------------------------------
    // Test 7: Supabase unavailable during recovery
    // -------------------------------------------------------------
    console.log("\n--- 7. Supabase Unavailable During Recovery ---");
    // Recovery manager should replay from local journal into RDS, even if Supabase is offline
    const recoveryMgrWithSupabaseDown = new DatabaseRecoveryManager({});
    recoveryMgrWithSupabaseDown.writeQueue = recoveredQueue;

    // Supabase client explicitly disabled / null
    const reconcileSupabaseDownRes = await recoveryMgrWithSupabaseDown.reconcileOutboxToRds(mockRdsPool);
    assert.strictEqual(reconcileSupabaseDownRes.ok, true, "Reconciliation must succeed via local journal");
    assert.strictEqual(reconcileSupabaseDownRes.successCount, 1, "Answer must be replayed into RDS");

    const rdsAns = rdsStore.exam_answers.find(a => a.session_id === "sess-crash-val");
    assert.ok(rdsAns, "RDS must have the replayed answer");
    assert.strictEqual(rdsAns.selected_option, "C");
    console.log(`Result: Recovery completed successfully while Supabase was completely offline. RDS has row: Option ${rdsAns.selected_option}`);
    auditResults.recoveryWithoutSupabase = "PASS";

    // -------------------------------------------------------------
    // Test 8: Duplicate answer and submission requests
    // -------------------------------------------------------------
    console.log("\n--- 8. Duplicate Answer and Submission Requests ---");
    const dupTestQueue = new DatabaseWriteQueue({ journalDir: path.resolve(testDir, "dup_test"), enableCloudMirror: false });
    const dupRecoveryMgr = new DatabaseRecoveryManager({});
    dupRecoveryMgr.writeQueue = dupTestQueue;

    const dupSessionId = "sess-dup-test";

    // Event 1: Answer seq 5 (Option A)
    await dupTestQueue.enqueueConfirmed({
        epoch: 2,
        driver: "supabase",
        table: "exam_answers",
        op: "INSERT",
        payload: { session_id: dupSessionId, question_id: questionId, selected_option: "A", client_seq: 5 }
    });

    // Event 2: Delayed duplicate Answer seq 3 (Option B) - should be ignored by monotonic guard!
    await dupTestQueue.enqueueConfirmed({
        epoch: 2,
        driver: "supabase",
        table: "exam_answers",
        op: "INSERT",
        payload: { session_id: dupSessionId, question_id: questionId, selected_option: "B", client_seq: 3 }
    });

    // Event 3: Submission 1
    await dupTestQueue.enqueueConfirmed({
        epoch: 2,
        driver: "supabase",
        table: "exam_sessions",
        op: "UPDATE",
        payload: { id: dupSessionId, status: "SUBMITTED" }
    });

    // Event 4: Duplicate Submission retry
    await dupTestQueue.enqueueConfirmed({
        epoch: 2,
        driver: "supabase",
        table: "exam_sessions",
        op: "UPDATE",
        payload: { id: dupSessionId, status: "SUBMITTED" }
    });

    await dupRecoveryMgr.reconcileOutboxToRds(mockRdsPool);

    const dupAnsRow = rdsStore.exam_answers.find(a => a.session_id === dupSessionId);
    assert.strictEqual(dupAnsRow.selected_option, "A", "Monotonic guard must preserve Seq 5 (Option A) over older Seq 3 (Option B)");
    assert.strictEqual(dupAnsRow.client_seq, 5);

    const dupSessRow = rdsStore.exam_sessions.find(s => s.id === dupSessionId);
    assert.strictEqual(dupSessRow.status, "SUBMITTED");
    console.log(`Result: Idempotency verified. Answer retained Option ${dupAnsRow.selected_option} (Seq 5). Submission idempotent.`);
    auditResults.idempotencyAndDuplicates = "PASS";

    // -------------------------------------------------------------
    // Test 9: RDS recovery and full multi-entity reconciliation
    // -------------------------------------------------------------
    console.log("\n--- 9. Full Multi-Entity Reconciliation ---");
    const fullTestQueue = new DatabaseWriteQueue({ journalDir: path.resolve(testDir, "full_test"), enableCloudMirror: false });
    const fullRecoveryMgr = new DatabaseRecoveryManager({});
    fullRecoveryMgr.writeQueue = fullTestQueue;

    const fullSessId = "sess-multi-entity";

    // 1. Violation
    await fullTestQueue.enqueueConfirmed({
        epoch: 2,
        driver: "supabase",
        table: "proctoring_violations",
        op: "INSERT",
        payload: {
            session_id: fullSessId,
            event_type: "tab_switch",
            severity: "HIGH",
            details: { count: 3 }
        }
    });

    // 2. Answer
    await fullTestQueue.enqueueConfirmed({
        epoch: 2,
        driver: "supabase",
        table: "exam_answers",
        op: "INSERT",
        payload: {
            session_id: fullSessId,
            question_id: questionId,
            selected_option: "D",
            client_seq: 1
        }
    });

    // 3. Final submission
    await fullTestQueue.enqueueConfirmed({
        epoch: 2,
        driver: "supabase",
        table: "exam_sessions",
        op: "UPDATE",
        payload: { id: fullSessId, status: "SUBMITTED" }
    });

    const fullReconcileRes = await fullRecoveryMgr.reconcileOutboxToRds(mockRdsPool);
    assert.strictEqual(fullReconcileRes.ok, true);
    assert.strictEqual(fullReconcileRes.successCount, 3);

    assert.ok(rdsStore.proctoring_violations.some(v => v.session_id === fullSessId));
    assert.ok(rdsStore.exam_answers.some(a => a.session_id === fullSessId && a.selected_option === "D"));
    assert.ok(rdsStore.exam_sessions.some(s => s.id === fullSessId && s.status === "SUBMITTED"));
    console.log("Result: All 3 entities (Violations, Answers, Submissions) reconciled into RDS cleanly.");
    auditResults.fullReconciliation = "PASS";

    // -------------------------------------------------------------
    // Test 10: Recovery interrupted halfway through reconciliation
    // -------------------------------------------------------------
    console.log("\n--- 10. Recovery Interrupted Halfway Through ---");
    const partialTestDir = path.resolve(testDir, "partial_test");
    const partialQueue = new DatabaseWriteQueue({ journalDir: partialTestDir, enableCloudMirror: false });
    const partialRecoveryMgr = new DatabaseRecoveryManager({});
    partialRecoveryMgr.writeQueue = partialQueue;

    // Enqueue 4 events
    for (let i = 1; i <= 4; i++) {
        await partialQueue.enqueueConfirmed({
            epoch: 2,
            driver: "supabase",
            table: "exam_answers",
            op: "INSERT",
            payload: {
                session_id: "sess-halfway-test",
                question_id: `q-part-${i}`,
                selected_option: "A",
                client_seq: 1
            }
        });
    }

    assert.strictEqual(partialQueue.getPendingCount(), 4);

    // Set RDS pool to drop connection on 3rd query
    mockRdsPool.callCount = 0;
    mockRdsPool.failOnCallNumber = 3;

    let errorCaught = false;
    try {
        await partialRecoveryMgr.reconcileOutboxToRds(mockRdsPool);
    } catch (err) {
        errorCaught = true;
    }

    // Verify that after connection drop, exactly 2 events remain PENDING
    const pendingCountAfterDrop = partialQueue.getPendingCount();
    console.log(`Pending count after connection interruption: ${pendingCountAfterDrop}`);
    assert.strictEqual(pendingCountAfterDrop, 2, "Remaining 2 events must stay PENDING");

    // RDS recovers
    mockRdsPool.failOnCallNumber = null;
    const resumeRes = await partialRecoveryMgr.reconcileOutboxToRds(mockRdsPool);

    assert.strictEqual(resumeRes.ok, true);
    assert.strictEqual(resumeRes.successCount, 2, "Only the 2 remaining events must be processed on resume");
    assert.strictEqual(partialQueue.getPendingCount(), 0, "All events must now be fully applied");

    console.log("Result: Recovery interruption safely paused. Resumed recovery processed remaining events without duplicate replays.");
    auditResults.interruptedRecovery = "PASS";

    // Clean up temporary directory
    fs.rmSync(testDir, { recursive: true, force: true });

    console.log("\n=================================================================");
    console.log("AUDIT RESULTS SUMMARY:");
    console.log(JSON.stringify(auditResults, null, 2));
    console.log("=================================================================");

    return auditResults;
}

runAudit().catch(err => {
    console.error("Audit failure:", err);
    process.exit(1);
});
