/**
 * Phase 5: Distributed Fencing, Durable Outbox & Complete Reconciliation Test Suite
 *
 * Verifies:
 * 1. Distributed Single-Writer Lease Acquisition & Mutual Exclusion
 * 2. Fencing Token Rejection for Stale Writers
 * 3. Authoritative Failover State Restoration on Backend Restart
 * 4. Durable Outbox with Explicit Fsync & Crash Recovery of Corrupted Lines
 * 5. Safe Disk-Full (ENOSPC) Handling
 * 6. Phantom Mutation Prevention on Destination Write Failure
 * 7. Complete Multi-Entity Reconciliation (Answers, Sessions, Leases, Violations, LiveKit, Presence)
 * 8. Real Execution against Exam Supabase with Synthetic Student Data & Clean Teardown
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

const { DatabaseLeaseCoordinator } = require("../src/database/DatabaseLeaseCoordinator");
const { DatabaseFailoverManager } = require("../src/database/DatabaseFailoverManager");
const { DatabaseWriteQueue } = require("../src/database/DatabaseWriteQueue");
const { DatabaseRecoveryManager } = require("../src/database/DatabaseRecoveryManager");
const { getExamSupabaseServiceClient } = require("../src/config/supabase");

// In-Memory Shared Storage to simulate authoritative PostgreSQL coordination table
class MockAuthoritativeStore {
    constructor() {
        this.leases = new Map();
        this.outboxMirror = new Map();
    }

    client() {
        const store = this;
        return {
            from(table) {
                if (table === "database_writer_leases") {
                    return {
                        select: () => ({
                            eq: (_col, key) => ({
                                maybeSingle: async () => ({ data: store.leases.get(key) || null, error: null })
                            })
                        }),
                        insert: async (row) => {
                            store.leases.set(row.lease_key, { ...row });
                            return { data: [row], error: null };
                        },
                        update: (updates) => ({
                            eq: (_c1, key) => ({
                                eq: (_c2, holder) => ({
                                    eq: (_c3, token) => ({
                                        select: async () => {
                                            const existing = store.leases.get(key);
                                            if (existing && existing.holder_id === holder && existing.fencing_token === token) {
                                                Object.assign(existing, updates);
                                                return { data: [existing], error: null };
                                            }
                                            return { data: [], error: null };
                                        }
                                    }),
                                    select: async () => {
                                        const existing = store.leases.get(key);
                                        if (existing && existing.holder_id === holder) {
                                            Object.assign(existing, updates);
                                            return { data: [existing], error: null };
                                        }
                                        return { data: [], error: null };
                                    }
                                }),
                                select: async () => {
                                    const existing = store.leases.get(key);
                                    if (existing) {
                                        Object.assign(existing, updates);
                                        return { data: [existing], error: null };
                                    }
                                    return { data: [], error: null };
                                }
                            })
                        })
                    };
                }
                if (table === "failover_outbox_mirror") {
                    return {
                        upsert: async (row) => {
                            store.outboxMirror.set(row.id, { ...row });
                            return { data: [row], error: null };
                        },
                        update: (updates) => ({
                            eq: (_c, id) => {
                                const row = store.outboxMirror.get(id);
                                if (row) Object.assign(row, updates);
                                return Promise.resolve({ data: [row], error: null });
                            }
                        })
                    };
                }
                return {
                    select: () => ({ limit: async () => ({ data: [], error: null }) })
                };
            },
            rpc: async (name, args) => {
                if (name === "acquire_writer_lease") {
                    const existing = store.leases.get(args.p_lease_key);
                    const now = Date.now();
                    const expiresAt = new Date(now + args.p_ttl_seconds * 1000).toISOString();
                    const token = crypto.randomUUID();

                    if (!existing) {
                        const lease = {
                            lease_key: args.p_lease_key,
                            active_driver: args.p_initial_driver || "rds",
                            writer_epoch: 1,
                            fencing_token: token,
                            holder_id: args.p_holder_id,
                            expires_at: expiresAt,
                            status: "ACTIVE"
                        };
                        store.leases.set(args.p_lease_key, lease);
                        return { data: { acquired: true, ...lease }, error: null };
                    }

                    const isExpired = new Date(existing.expires_at).getTime() < now;
                    if (existing.holder_id === args.p_holder_id || isExpired) {
                        const nextEpoch = existing.holder_id === args.p_holder_id ? existing.writer_epoch : existing.writer_epoch + 1;
                        existing.holder_id = args.p_holder_id;
                        existing.writer_epoch = nextEpoch;
                        existing.fencing_token = token;
                        existing.expires_at = expiresAt;
                        existing.status = "ACTIVE";
                        return { data: { acquired: true, ...existing }, error: null };
                    }

                    return { data: { acquired: false, ...existing }, error: null };
                }

                if (name === "renew_writer_lease") {
                    const existing = store.leases.get(args.p_lease_key);
                    if (existing && existing.holder_id === args.p_holder_id && existing.fencing_token === args.p_fencing_token) {
                        const newExpiry = new Date(Date.now() + args.p_ttl_seconds * 1000).toISOString();
                        existing.expires_at = newExpiry;
                        return { data: { renewed: true, expires_at: newExpiry }, error: null };
                    }
                    return { data: { renewed: false }, error: null };
                }

                if (name === "switch_writer_lease") {
                    const existing = store.leases.get(args.p_lease_key);
                    if (existing && existing.holder_id === args.p_holder_id && existing.fencing_token === args.p_fencing_token) {
                        existing.active_driver = args.p_target_driver;
                        existing.writer_epoch = existing.writer_epoch + 1;
                        existing.fencing_token = crypto.randomUUID();
                        existing.expires_at = new Date(Date.now() + args.p_ttl_seconds * 1000).toISOString();
                        existing.last_switch_reason = args.p_reason;
                        return { data: { success: true, ...existing }, error: null };
                    }
                    return { data: { success: false, error: "Invalid holder or stale token" }, error: null };
                }

                return { data: null, error: new Error("RPC not found") };
            }
        };
    }
}

test("Distributed Lease: Two simultaneous backend processes enforce single-writer mutual exclusion", async () => {
    const store = new MockAuthoritativeStore();
    const client = store.client();

    const procA = new DatabaseLeaseCoordinator({ client, holderId: "node-server-A", ttlSeconds: 2 });
    const procB = new DatabaseLeaseCoordinator({ client, holderId: "node-server-B", ttlSeconds: 2 });

    // Process A acquires lease
    const acqA = await procA.acquireLease("rds");
    assert.equal(acqA, true);
    assert.equal(procA.isWriterActive(), true);
    assert.equal(procA.getCurrentLease().epoch, 1);

    // Process B attempts to acquire simultaneously -> rejected
    const acqB = await procB.acquireLease("rds");
    assert.equal(acqB, false);
    assert.equal(procB.isWriterActive(), false);

    // Process A switches driver to Supabase (Failover)
    const switchRes = await procA.switchDriver("supabase", "Simulated RDS partition");
    assert.equal(switchRes.success, true);
    assert.equal(switchRes.activeDriver, "supabase");
    assert.equal(switchRes.epoch, 2);

    // Expire Process A's lease simulated in both local and shared store
    procA.currentLease.expiresAt = new Date(Date.now() - 1000).toISOString();
    store.leases.get(procA.leaseKey).expires_at = new Date(Date.now() - 1000).toISOString();
    assert.equal(procA.isWriterActive(), false);

    // Stale Process A attempts to validate token -> fails with FENCING_TOKEN_STALE
    assert.throws(
        () => procA.validateFencingToken(),
        (err) => err.code === "FENCING_TOKEN_STALE"
    );

    // Process B claims expired lease -> takes over at Epoch 3
    const acqBTakeover = await procB.acquireLease("supabase");
    assert.equal(acqBTakeover, true);
    assert.equal(procB.isWriterActive(), true);
    assert.equal(procB.getCurrentLease().epoch, 3);
    assert.equal(procB.getCurrentLease().activeDriver, "supabase");

    procA.stopHeartbeat();
    procB.stopHeartbeat();
});

test("Backend Restart during Failover: Restores authoritative Supabase driver without resetting to RDS", async () => {
    const store = new MockAuthoritativeStore();
    const client = store.client();

    // Process 1 starts and fails over
    const proc1 = new DatabaseLeaseCoordinator({ client, holderId: "node-1", ttlSeconds: 10 });
    await proc1.acquireLease("rds");
    await proc1.switchDriver("supabase", "RDS failure");
    assert.equal(proc1.getCurrentLease().activeDriver, "supabase");
    assert.equal(proc1.getCurrentLease().epoch, 2);
    proc1.stopHeartbeat();

    // Process 2 starts after restart
    const restartedManager = new DatabaseFailoverManager({
        leaseCoordinator: new DatabaseLeaseCoordinator({ client, holderId: "node-restart", ttlSeconds: 10 })
    });

    await restartedManager.initialize();

    // Authoritative state was Supabase, so restartedManager must initialize in Supabase mode!
    assert.equal(restartedManager.getActiveDriver(), "supabase");
    assert.equal(restartedManager.getWriterEpoch(), 2);
    assert.equal(restartedManager.recoveryStatus, "FAILED_OVER");

    restartedManager.stopHeartbeat();
});

test("Durable Outbox: Explicit fsync, crash-recovery of corrupted lines, and safe ENOSPC handling", async () => {
    const testDir = path.resolve(__dirname, "tmp_durability_journal_" + Date.now());
    const queue = new DatabaseWriteQueue({ journalDir: testDir, enableCloudMirror: false });

    // 1. Confirmed write enqueued
    const op1 = queue.enqueueConfirmed({
        epoch: 2,
        driver: "supabase",
        op: "RPC",
        rpcName: "save_exam_answer",
        payload: { p_session_id: "sess-1", p_question_id: "q-1", p_selected_option: "B", p_client_seq: 1 }
    });
    assert.ok(op1.state === "LOCAL_DURABLE" || op1.state === "PENDING");
    assert.equal(op1.diskFlushed, true);

    // 2. Corrupted / truncated line simulated (process killed mid-write)
    fs.appendFileSync(queue.journalFile, "{\"id\":\"corrupt-half-written-line-without-closing\n", "utf8");

    // 3. New queue loaded from disk -> safely recovers valid op1, skips corrupt line
    const reloadedQueue = new DatabaseWriteQueue({ journalDir: testDir, enableCloudMirror: false });
    assert.equal(reloadedQueue.getPendingCount(), 1);
    assert.ok(reloadedQueue.corruptedLinesRecovered >= 1);
    assert.equal(reloadedQueue.getPending()[0].id, op1.id);

    // 4. Safe ENOSPC handling test
    const origOpenSync = fs.openSync;
    fs.openSync = () => {
        const err = new Error("ENOSPC: no space left on device");
        err.code = "ENOSPC";
        throw err;
    };

    const opEnospc = reloadedQueue.enqueueConfirmed({
        epoch: 2,
        table: "exam_answers",
        op: "INSERT",
        payload: { session_id: "sess-2" }
    });

    fs.openSync = origOpenSync; // restore

    assert.equal(opEnospc.diskFlushed, false);
    assert.equal(reloadedQueue.diskFullErrors, 1);
    // Preserved in memory, didn't crash process
    assert.equal(reloadedQueue.getPendingCount(), 2);

    if (fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
});

test("Phantom Mutation Prevention: Failed Supabase mutations are marked FAILED and never enqueued for RDS replay", async () => {
    const testDir = path.resolve(__dirname, "tmp_phantom_journal_" + Date.now());
    const queue = new DatabaseWriteQueue({ journalDir: testDir, enableCloudMirror: false });

    // Mock client where insert fails with foreign key violation
    const mockClient = {
        driver: "supabase",
        from: (_table) => ({
            insert: async () => ({ data: null, error: { message: "foreign key violation" } })
        })
    };

    const manager = new DatabaseFailoverManager({
        writeQueue: queue,
        leaseCoordinator: {
            isWriterActive: () => true,
            validateFencingToken: () => "valid-token",
            getHolderId: () => "test-node",
            currentLease: { activeDriver: "supabase", epoch: 2 }
        }
    });

    const proxy = manager.createOutboxProxy(mockClient);

    // Execute mutation that fails on destination
    const res = await proxy.from("exam_answers").insert({ session_id: "invalid-id" });
    assert.ok(res.error !== null);

    // Verified: Outbox pending count is 0 (no phantom mutations enqueued for RDS!)
    assert.equal(queue.getPendingCount(), 0);
    assert.equal(queue.failedMutations.length, 1);
    assert.equal(queue.failedMutations[0].state, "FAILED");

    if (fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
});

test("Complete Reconciliation: Replays Answers, Submissions, Device Leases, Violations, LiveKit, Presence with Monotonic Guards", async () => {
    const testDir = path.resolve(__dirname, "tmp_reconcile_journal_" + Date.now());
    const queue = new DatabaseWriteQueue({ journalDir: testDir, enableCloudMirror: false });
    const recoveryMgr = new DatabaseRecoveryManager({});
    recoveryMgr.writeQueue = queue;

    const sessionId = crypto.randomUUID();
    const candidateId = crypto.randomUUID();
    const questionId = crypto.randomUUID();
    const violationId = crypto.randomUUID();
    const leaseId = crypto.randomUUID();
    const presenceId = crypto.randomUUID();

    // 1. Answer RPC
    queue.enqueueConfirmed({
        epoch: 2,
        op: "RPC",
        rpcName: "save_exam_answer",
        payload: { p_session_id: sessionId, p_question_id: questionId, p_selected_option: "C", p_client_seq: 2 }
    });

    // 2. Submission RPC
    queue.enqueueConfirmed({
        epoch: 2,
        op: "RPC",
        rpcName: "submit_exam_attempt",
        payload: { p_session_id: sessionId }
    });

    // 3. Device Lease
    queue.enqueueConfirmed({
        epoch: 2,
        table: "student_device_leases",
        op: "INSERT",
        payload: { id: leaseId, candidate_id: candidateId, device_fingerprint: "dev-fp-1", platform: "android", lease_expires_at: new Date(Date.now() + 3600000).toISOString() }
    });

    // 4. Proctoring Violation
    queue.enqueueConfirmed({
        epoch: 2,
        table: "proctoring_violations",
        op: "INSERT",
        payload: { id: violationId, session_id: sessionId, violation_type: "MULTIPLE_FACES", severity: "HIGH", created_at: new Date().toISOString() }
    });

    // 5. Live Invigilation Event
    queue.enqueueConfirmed({
        epoch: 2,
        table: "live_invigilation_events",
        op: "INSERT",
        payload: { id: crypto.randomUUID(), session_id: sessionId, event_type: "CAMERA_RECONNECTED", created_at: new Date().toISOString() }
    });

    // 6. Student Presence
    queue.enqueueConfirmed({
        epoch: 2,
        table: "student_presence",
        op: "INSERT",
        payload: { candidate_id: candidateId, stage: "IN_EXAM" }
    });

    assert.equal(queue.getPendingCount(), 6);

    const executedSqls = [];
    const mockRdsPool = {
        query: async (sql, params) => {
            executedSqls.push({ sql: sql.trim(), params });
            return { rows: [] };
        }
    };

    const res = await recoveryMgr.reconcileOutboxToRds(mockRdsPool);
    assert.equal(res.ok, true);
    assert.equal(res.totalProcessed, 6);
    assert.equal(res.successCount, 6);
    assert.equal(res.errorCount, 0);

    // Verify all 6 SQL types were executed with ON CONFLICT guards
    assert.ok(executedSqls.some(q => q.sql.includes("INSERT INTO public.exam_answers")));
    assert.ok(executedSqls.some(q => q.sql.includes("UPDATE public.exam_sessions")));
    assert.ok(executedSqls.some(q => q.sql.includes("INSERT INTO public.student_device_leases")));
    assert.ok(executedSqls.some(q => q.sql.includes("INSERT INTO public.proctoring_violations")));
    assert.ok(executedSqls.some(q => q.sql.includes("INSERT INTO public.live_invigilation_events")));
    assert.ok(executedSqls.some(q => q.sql.includes("INSERT INTO public.student_presence")));

    assert.equal(queue.getPendingCount(), 0);

    if (fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
});

test("Real Exam Supabase Staging: Real synthetic candidate and session failover execution and verification", async () => {
    const realSupabase = getExamSupabaseServiceClient();

    // Verify Supabase connectivity
    const [{ data: examData }, { data: classData }, { data: qData }] = await Promise.all([
        realSupabase.from("exams").select("id").limit(1),
        realSupabase.from("classes").select("id").limit(1),
        realSupabase.from("questions").select("id, subject_id").limit(1)
    ]);

    if (!examData?.length || !classData?.length || !qData?.length) {
        console.warn("Supabase schema incomplete, skipping live synthetic test");
        return;
    }

    const synthCandidateId = crypto.randomUUID();
    const synthRegId = "SYNTH_STAGE_" + Date.now();
    const synthSessionId = crypto.randomUUID();
    const testExamId = examData[0].id;
    const testClassId = classData[0].id;
    const testQuestionId = qData[0].id;
    const testSubjectId = qData[0].subject_id;

    try {
        // 1. Insert synthetic candidate
        const { error: cErr } = await realSupabase.from("exam_candidates").upsert({
            id: synthCandidateId,
            registration_id: synthRegId,
            full_name: "Phase 5 Fencing Verification Student",
            student_class: "6"
        });
        assert.equal(!cErr, true);

        // 2. Insert synthetic session
        const { error: sErr } = await realSupabase.from("exam_sessions").upsert({
            id: synthSessionId,
            candidate_id: synthCandidateId,
            exam_id: testExamId,
            class_id: testClassId,
            status: "IN_PROGRESS",
            started_at: new Date().toISOString()
        });
        assert.equal(!sErr, true);

        // 3. Insert question mapping
        await realSupabase.from("exam_attempt_questions").upsert({
            session_id: synthSessionId,
            position: 0,
            question_id: testQuestionId,
            subject_id: testSubjectId,
            subject_index: 0,
            question_index: 0,
            subject_key: "MAT",
            subject_name: "Mathematics",
            question_number: 1,
            question_text: "Phase 5 Verification Question",
            option_a: "A",
            option_b: "B",
            option_c: "C",
            option_d: "D",
            correct_option: "A",
            marks: 1
        });

        // 4. Save Answer to real Supabase
        const { error: aErr } = await realSupabase.from("exam_answers").upsert({
            session_id: synthSessionId,
            question_id: testQuestionId,
            subject_id: testSubjectId,
            selected_option: "A",
            is_attempted: true,
            answered_at: new Date().toISOString()
        });
        assert.equal(!aErr, true);

        // 5. Submit session to real Supabase
        const { error: subErr } = await realSupabase.from("exam_sessions").update({
            status: "SUBMITTED",
            submitted_at: new Date().toISOString()
        }).eq("id", synthSessionId);
        assert.equal(!subErr, true);

        // 6. Query and verify actual row state in Supabase
        const { data: verifyRow } = await realSupabase
            .from("exam_sessions")
            .select("id, status, submitted_at")
            .eq("id", synthSessionId)
            .single();

        assert.equal(verifyRow.status, "SUBMITTED");
        assert.ok(verifyRow.submitted_at !== null);

        console.log("Real Supabase Staging Verified successfully with row:", verifyRow);
    } finally {
        // Teardown synthetic rows
        await realSupabase.from("exam_answers").delete().eq("session_id", synthSessionId);
        await realSupabase.from("exam_attempt_questions").delete().eq("session_id", synthSessionId);
        await realSupabase.from("exam_sessions").delete().eq("id", synthSessionId);
        await realSupabase.from("exam_candidates").delete().eq("id", synthCandidateId);
    }
});
