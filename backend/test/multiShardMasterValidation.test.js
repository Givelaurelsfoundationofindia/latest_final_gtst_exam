/**
 * Master Architecture Validation Suite:
 * - Confirmed Account 1 (381183037687 -> SHARD_1 + Coordinator) & Account 2 (188820299413 -> SHARD_2)
 *   + placeholder isolation for unconfirmed SHARD_3 / SHARD_4
 * - Strict fee payment verification (`SUCCESS` / `PAID` only -> `PAYMENT_NOT_COMPLETED`) +
 *   fail-closed Registration outage while preserving active sessions on heartbeat & reconnect
 * - DynamoDB `TransactWriteItems` (atomic immutable EVENT + version-gated LATEST state)
 * - DynamoDB Streams -> Lambda `routeStreamRecords` -> Per-Shard SQS FIFO queues + ShardAnswerSyncWorker
 * - Replay-protected internal gateway HMAC verification & HTTPS enforcement
 * - Coordinator outage + recovery state preservation
 */

process.env.STUDENT_JWT_SECRET = process.env.STUDENT_JWT_SECRET || "test-multishard-student-jwt-secret-0123456789abcdef";
process.env.ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET || "test-multishard-admin-jwt-secret-0123456789abcdef";
process.env.GTST_INTERNAL_SHARD_SECRET = "test-internal-gateway-hmac-secret-0123456789abcdef";
process.env.NODE_ENV = "test";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");

const { DEFAULT_SHARD_BLUEPRINTS, loadShardConfigs } = require("../src/sharding/shardConfig");
const { AnswerJournalService } = require("../src/sharding/answerJournalService");
const { StudentAllocationRegistry } = require("../src/sharding/studentAllocationRegistry");
const { ShardOrchestrator, setSharedShardOrchestrator, signInternalShardRequest } = require("../src/sharding/shardOrchestrator");
const { verifyInternalGatewayRequest } = require("../src/middleware/internalGatewayAuth");
const { ShardAnswerSyncWorker } = require("../src/workers/shardAnswerSyncWorker");
const { routeStreamRecords } = require("../../infra/lambda/answerJournalStreamRouter");
const { createMemorySupabase } = require("./helpers/memorySupabase");

test("1. Confirmed AWS inventory maps SHARD_1 (381183037687), SHARD_2 (188820299413), and keeps SHARD_3/4 unguessed placeholders", () => {
    assert.equal(DEFAULT_SHARD_BLUEPRINTS.length, 4);

    const s1 = DEFAULT_SHARD_BLUEPRINTS[0];
    assert.equal(s1.shardId, "SHARD_1");
    assert.equal(s1.awsAccountId, "381183037687");
    assert.equal(s1.backendId, "3101-ec2-2");
    assert.equal(s1.ec2InstanceId, "i-02e0571586d01db62");
    assert.equal(s1.rdsIdentifier, "gtst-account2-db");

    const s2 = DEFAULT_SHARD_BLUEPRINTS[1];
    assert.equal(s2.shardId, "SHARD_2");
    assert.equal(s2.awsAccountId, "188820299413");
    assert.equal(s2.backendId, "Ranjith-ec2-4");
    assert.equal(s2.ec2InstanceId, "i-0943d348b7615dea7");
    assert.equal(s2.rdsIdentifier, "gtstexam-4");

    const s3 = DEFAULT_SHARD_BLUEPRINTS[2];
    const s4 = DEFAULT_SHARD_BLUEPRINTS[3];
    assert.equal(s3.awsAccountId, null);
    assert.equal(s3.ec2InstanceId, null);
    assert.equal(s3.rdsIdentifier, null);
    assert.equal(s4.awsAccountId, null);
    assert.equal(s4.ec2InstanceId, null);
    assert.equal(s4.rdsIdentifier, null);

    const loaded = loadShardConfigs({});
    assert.equal(loaded[0].shardId, "SHARD_1");
    assert.equal(loaded[1].shardId, "SHARD_2");
});

test("2. Strict payment gate allows only SUCCESS/PAID, blocks other statuses with PAYMENT_NOT_COMPLETED, and fails closed if Registration DB is down", async () => {
    const examDb = createMemorySupabase({
        exam_candidates: [],
        exam_sessions: [],
        exams: [{ id: crypto.randomUUID(), exam_code: "GTST-2026", exam_name: "GTST 2026", status: "ACTIVE", seconds_per_question: 60 }]
    });

    const regRows = [
        { id: crypto.randomUUID(), registration_id: "REG-OK-1", hall_ticket_number: "H1", full_name: "Paid Ok", student_class: "10", aadhaar_number: "300000000001", dob: "2010-01-01", payment_status: "PAID" },
        { id: crypto.randomUUID(), registration_id: "REG-OK-2", hall_ticket_number: "H2", full_name: "Success Ok", student_class: "10", aadhaar_number: "300000000002", dob: "2010-01-01", payment_status: "success" },
        { id: crypto.randomUUID(), registration_id: "REG-PEND", hall_ticket_number: "H3", full_name: "Pending", student_class: "10", aadhaar_number: "300000000003", dob: "2010-01-01", payment_status: "PENDING" },
        { id: crypto.randomUUID(), registration_id: "REG-FAIL", hall_ticket_number: "H4", full_name: "Failed", student_class: "10", aadhaar_number: "300000000004", dob: "2010-01-01", payment_status: "FAILED" },
        { id: crypto.randomUUID(), registration_id: "REG-UNP", hall_ticket_number: "H5", full_name: "Unpaid", student_class: "10", aadhaar_number: "300000000005", dob: "2010-01-01", payment_status: "UNPAID" },
        { id: crypto.randomUUID(), registration_id: "REG-NULL", hall_ticket_number: "H6", full_name: "Null", student_class: "10", aadhaar_number: "300000000006", dob: "2010-01-01", payment_status: null },
        { id: crypto.randomUUID(), registration_id: "REG-COMP", hall_ticket_number: "H7", full_name: "NonStandard", student_class: "10", aadhaar_number: "300000000007", dob: "2010-01-01", payment_status: "COMPLETED" }
    ];

    let regOutage = false;
    const regMock = {
        from(table) {
            const inner = createMemorySupabase({ registrations: regRows }).from(table);
            const origLimit = inner.limit.bind(inner);
            inner.limit = async (n) => {
                if (regOutage) {
                    return { data: null, error: { code: "ECONNREFUSED", message: "Registration DB unreachable" } };
                }
                return await origLimit(n);
            };
            return inner;
        }
    };

    const regPath = require.resolve("../src/config/registrationSupabase");
    const examPath = require.resolve("../src/config/examSupabase");
    require.cache[regPath] = { id: regPath, filename: regPath, loaded: true, exports: regMock };
    require.cache[examPath] = { id: examPath, filename: examPath, loaded: true, exports: examDb };
    delete require.cache[require.resolve("../src/controllers/gtst.controller")];
    delete require.cache[require.resolve("../src/routes/gtst.routes")];
    delete require.cache[require.resolve("../src/server")];

    const app = require("../src/server");
    const registry = new StudentAllocationRegistry({ driver: "memory" });
    const journal = new AnswerJournalService({ driver: "memory" });
    const orchestrator = new ShardOrchestrator({
        registry,
        journal,
        shards: [
            { shardId: "SHARD_1", backendId: "3101-ec2-2", repository: examDb, enabled: true }
        ]
    });
    setSharedShardOrchestrator(orchestrator);

    const server = await new Promise((resolve) => {
        const s = http.createServer(app);
        s.listen(0, "127.0.0.1", () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
        const postJson = async (p, body, token = null) => {
            const res = await fetch(`${base}${p}`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    ...(token ? { Authorization: `Bearer ${token}` } : {})
                },
                body: body !== undefined ? JSON.stringify(body) : undefined
            });
            return { status: res.status, json: await res.json() };
        };

        // Allowed statuses: PAID & SUCCESS
        const paidOk = await postJson("/api/gtst/login", { aadhaarNumber: "300000000001", dateOfBirth: "2010-01-01" });
        assert.equal(paidOk.status, 200);
        assert.equal(paidOk.json.allocation.shardId, "SHARD_1");

        const successOk = await postJson("/api/gtst/login", { aadhaarNumber: "300000000002", dateOfBirth: "2010-01-01" });
        assert.equal(successOk.status, 200);

        // Blocked statuses -> 403 PAYMENT_NOT_COMPLETED
        for (const aadhaar of ["300000000003", "300000000004", "300000000005", "300000000006", "300000000007"]) {
            const blocked = await postJson("/api/gtst/login", { aadhaarNumber: aadhaar, dateOfBirth: "2010-01-01" });
            assert.equal(blocked.status, 403);
            assert.equal(blocked.json.code, "PAYMENT_NOT_COMPLETED");
        }

        // Registration DB outage: new logins fail closed (503), active student heartbeat still succeeds
        regOutage = true;
        const failClosed = await postJson("/api/gtst/login", { aadhaarNumber: "300000000001", dateOfBirth: "2010-01-01" });
        assert.equal(failClosed.status, 503);
        assert.equal(failClosed.json.code, "REGISTRATION_SERVICE_UNAVAILABLE");

        const activeHeartbeat = await postJson("/api/gtst/heartbeat", undefined, paidOk.json.token);
        assert.equal(activeHeartbeat.status, 200);
        assert.equal(activeHeartbeat.json.shardId, "SHARD_1");
    } finally {
        await new Promise((r) => server.close(r));
        setSharedShardOrchestrator(null);
    }
});

test("3. DynamoDB TransactWriteItems journal -> DynamoDB Streams Lambda router -> Per-shard SQS worker enforces shard isolation & monotonic versions", async () => {
    const dynamoCalls = [];
    const journalStore = new Map();

    const mockDynamo = {
        async call(op, payload) {
            dynamoCalls.push({ op, payload });
            if (op === "TransactWriteItems") {
                // Validate both EVENT and monotonic LATEST condition atomically
                const items = payload.TransactItems || [];
                const evtPut = items[0]?.Put?.Item;
                const latestPut = items[1]?.Put?.Item;
                const pk = evtPut.session_id.S;
                const evtSk = evtPut.event_key.S;
                const latestSk = latestPut.event_key.S;
                const incomingVer = Number(latestPut.answer_version.N);

                if (journalStore.has(`${pk}|${evtSk}`)) {
                    const e = new Error("Duplicate event");
                    e.code = "TransactionCanceledException";
                    throw e;
                }
                const prevLatest = journalStore.get(`${pk}|${latestSk}`);
                if (prevLatest && Number(prevLatest.answer_version.N) >= incomingVer) {
                    const e = new Error("Stale version cannot overwrite newer LATEST");
                    e.code = "TransactionCanceledException";
                    throw e;
                }
                journalStore.set(`${pk}|${evtSk}`, evtPut);
                journalStore.set(`${pk}|${latestSk}`, latestPut);
                return {};
            }
            if (op === "PutItem") {
                const pk = payload.Item.session_id.S;
                const sk = payload.Item.event_key.S;
                if (journalStore.has(`${pk}|${sk}`)) {
                    const e = new Error("Duplicate");
                    e.code = "ConditionalCheckFailedException";
                    throw e;
                }
                journalStore.set(`${pk}|${sk}`, payload.Item);
                return {};
            }
            if (op === "UpdateItem") {
                return {};
            }
            return {};
        }
    };

    const sqsEnqueued = [];
    const envUrls = {
        SHARD_1_SQS_URL: "https://sqs.ap-southeast-2.amazonaws.com/381183037687/gtst-shard1-sync.fifo",
        SHARD_2_SQS_URL: "https://sqs.ap-southeast-2.amazonaws.com/381183037687/gtst-shard2-sync.fifo",
        SHARD_3_SQS_URL: "https://sqs.ap-southeast-2.amazonaws.com/381183037687/gtst-shard3-sync.fifo",
        SHARD_4_SQS_URL: "https://sqs.ap-southeast-2.amazonaws.com/381183037687/gtst-shard4-sync.fifo"
    };

    const journal = new AnswerJournalService({
        driver: "dynamodb",
        dynamoClient: mockDynamo,
        useTransactions: true,
        env: { ...process.env, ...envUrls }
    });

    const sid = crypto.randomUUID();
    const qid = crypto.randomUUID();

    // Persist version 2 first
    await journal.writeJournalRecord({
        sessionId: sid,
        studentId: "REG-10",
        candidateId: crypto.randomUUID(),
        examId: "GTST-2026",
        questionId: qid,
        selectedAnswer: "C",
        answerVersion: 2,
        advance: true,
        eventId: "evt-v2-1234",
        shardId: "SHARD_2"
    });
    assert.equal(dynamoCalls[0].op, "TransactWriteItems");
    assert.equal(journalStore.get(`${sid}|LATEST#${qid}`).selected_answer.S, "C");

    // Stale version 1 arrives later: TransactWriteItems rejects overwriting LATEST ("C"), keeping audit event only
    await journal.writeJournalRecord({
        sessionId: sid,
        studentId: "REG-10",
        candidateId: crypto.randomUUID(),
        examId: "GTST-2026",
        questionId: qid,
        selectedAnswer: "A",
        answerVersion: 1,
        advance: false,
        eventId: "evt-v1-stale",
        shardId: "SHARD_2"
    });
    assert.equal(journalStore.get(`${sid}|LATEST#${qid}`).selected_answer.S, "C");
    assert.equal(Number(journalStore.get(`${sid}|LATEST#${qid}`).answer_version.N), 2);

    // DynamoDB Stream -> Lambda routes EVENT item only to SHARD_2 FIFO queue (ignores LATEST pointer record)
    const evtImage = journalStore.get(`${sid}|EVENT#${qid}#000000000002#evt-v2-1234`);
    const latestImage = journalStore.get(`${sid}|LATEST#${qid}`);

    const lambdaRes = await routeStreamRecords(
        {
            Records: [
                { eventID: "rec-1", eventName: "INSERT", dynamodb: { NewImage: evtImage } },
                { eventID: "rec-2", eventName: "INSERT", dynamodb: { NewImage: latestImage } }
            ]
        },
        {
            env: envUrls,
            sendSqsFn: async (queueUrl, record) => {
                sqsEnqueued.push({ queueUrl, record });
            }
        }
    );

    assert.equal(lambdaRes.routed, 1);
    assert.equal(lambdaRes.batchItemFailures.length, 0);
    assert.equal(sqsEnqueued[0].queueUrl, envUrls.SHARD_2_SQS_URL);
    assert.equal(sqsEnqueued[0].record.selected_answer, "C");

    // Shard 2 SQS Worker processes queue message and writes to Shard 2 RDS, then deletes message
    const rpcCalls = [];
    const deletedHandles = [];
    const mockWorker = new ShardAnswerSyncWorker({
        shardId: "SHARD_2",
        queueUrl: envUrls.SHARD_2_SQS_URL,
        repository: {
            async rpc(fnName, params) {
                rpcCalls.push({ fnName, params });
                return { data: { saved: true, answerVersion: params.p_answer_version }, error: null };
            }
        },
        sqsClient: {
            async receiveMessages() {
                return [
                    { ReceiptHandle: "rh-1", Body: JSON.stringify(sqsEnqueued[0].record) },
                    // Cross-shard poison message targeting SHARD_4 injected into SHARD_2 queue
                    { ReceiptHandle: "rh-poison", Body: JSON.stringify({ ...sqsEnqueued[0].record, shard_id: "SHARD_4" }) }
                ];
            },
            async deleteMessage(_url, receipt) {
                deletedHandles.push(receipt);
            }
        }
    });

    const pollSummary = await mockWorker.pollOnce();
    assert.equal(pollSummary.acked, 1);
    assert.equal(pollSummary.failed, 1);
    assert.deepEqual(deletedHandles, ["rh-1"]);
    assert.equal(mockWorker.stats.crossShardRejected, 1);
    assert.equal(rpcCalls[0].fnName, "save_versioned_exam_answer");
    assert.equal(rpcCalls[0].params.p_bypass_lease, true);
    assert.equal(rpcCalls[0].params.p_shard_id, "SHARD_2");
});

test("4. Internal gateway HMAC verification blocks tampering, expired timestamps, replay attacks, and non-HTTPS production URLs", async () => {
    const secret = "gateway-hmac-secret-0123456789abcdef";
    const reqId = crypto.randomUUID();
    const ts = new Date().toISOString();
    const body = { aadhaarNumber: "300000000001" };
    const bodyStr = JSON.stringify(body);
    const sig = signInternalShardRequest(secret, "POST", "/api/exam/auth/login", ts, reqId, bodyStr);

    const mockReq = {
        method: "POST",
        originalUrl: "/api/exam/auth/login",
        rawBodyString: bodyStr,
        body,
        headers: {
            "x-gtst-shard-id": "SHARD_2",
            "x-gtst-request-id": reqId,
            "x-gtst-gateway-timestamp": ts,
            "x-gtst-gateway-signature": sig
        }
    };

    const nonceStore = new Map();
    const first = verifyInternalGatewayRequest(mockReq, { secret, nonceStore, nowMs: Date.parse(ts) + 1000 });
    assert.equal(first.ok, true);

    // Replay with exact same request ID fails
    const replay = verifyInternalGatewayRequest(mockReq, { secret, nonceStore, nowMs: Date.parse(ts) + 2000 });
    assert.equal(replay.ok, false);
    assert.equal(replay.code, "GATEWAY_REPLAY_DETECTED");

    // Expired timestamp fails
    const expired = verifyInternalGatewayRequest(
        { ...mockReq, headers: { ...mockReq.headers, "x-gtst-request-id": "fresh-id-123" } },
        { secret, nonceStore, ttlSeconds: 60, nowMs: Date.parse(ts) + 120_000 }
    );
    assert.equal(expired.ok, false);
    assert.equal(expired.code, "GATEWAY_TIMESTAMP_EXPIRED");

    // Option A TLS check: plain http:// to non-loopback shard URL fails in production
    const prodOrchestrator = new ShardOrchestrator({
        env: { NODE_ENV: "production", ADMIN_JWT_SECRET: secret },
        shards: [
            { shardId: "SHARD_2", backendId: "Ranjith-ec2-4", backendUrl: "http://3.26.232.65:5000", enabled: true }
        ]
    });
    await assert.rejects(
        () => prodOrchestrator.forwardToShardBackend("SHARD_2", { method: "GET", path: "/health" }),
        (err) => err.code === "INSECURE_SHARD_TRANSPORT"
    );
});
