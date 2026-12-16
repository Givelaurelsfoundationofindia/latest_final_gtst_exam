/**
 * Central Answer Durability Journal (`GTST_Answer_Journal`) + Per-Shard SQS / DLQ Retry &
 * PostgreSQL Shard Reconciliation Service.
 *
 * Critical Rules:
 * - Never acknowledge an answer as saved until the configured durable write succeeds!
 * - In `dynamodb` mode, uses `TransactWriteItems` to atomically persist:
 *   1) The immutable answer event (`record_kind = "EVENT"`), and
 *   2) The latest-answer representation (`record_kind = "LATEST"`, version-gated so older
 *      retries never overwrite newer answers).
 * - DynamoDB Streams -> Lambda router (and direct fallback enqueue) route events to the
 *   exact shard-specific SQS FIFO queue (`SHARD_1`..`SHARD_4`) + DLQ for idempotent upsert
 *   into that shard's private PostgreSQL RDS database.
 */
const crypto = require("node:crypto");
const { createDynamoDbRpcClient, createSqsRpcClient, toItem, fromItem, toAttr } = require("./awsSigV4Client");
const { normalizeShardKey } = require("./shardConfig");

class AnswerJournalService {
    constructor(options = {}) {
        const env = options.env || process.env;
        this.driver = (options.driver || env.ANSWER_JOURNAL_DRIVER || "none").trim().toLowerCase();
        this.tableName = options.tableName || env.DYNAMODB_JOURNAL_TABLE || "GTST_Answer_Journal";
        this.useTransactions = options.useTransactions ?? env.ANSWER_JOURNAL_USE_TRANSACTIONS !== "false";
        this.sqsQueueUrl = options.sqsQueueUrl || env.ANSWER_SYNC_SQS_URL || null;
        this.dlqQueueUrl = options.dlqQueueUrl || env.ANSWER_SYNC_DLQ_URL || null;
        this.maxSyncRetries = Number(options.maxSyncRetries || env.ANSWER_SYNC_MAX_RETRIES || 5);

        this.shardQueues = { ...(options.shardQueues || {}) };
        for (let i = 1; i <= 4; i += 1) {
            const key = `SHARD_${i}`;
            const legacyKey = `shard-${i}`;
            const sqsUrl = env[`SHARD_${i}_SQS_URL`] || this.shardQueues[key]?.sqsUrl || this.shardQueues[legacyKey]?.sqsUrl || this.sqsQueueUrl;
            const dlqUrl = env[`SHARD_${i}_DLQ_URL`] || this.shardQueues[key]?.dlqUrl || this.shardQueues[legacyKey]?.dlqUrl || this.dlqQueueUrl;
            if (sqsUrl || dlqUrl) {
                this.shardQueues[key] = { sqsUrl: sqsUrl || null, dlqUrl: dlqUrl || null };
                this.shardQueues[legacyKey] = { sqsUrl: sqsUrl || null, dlqUrl: dlqUrl || null };
            }
        }

        const hasAnySqs = Boolean(
            this.sqsQueueUrl ||
            this.dlqQueueUrl ||
            Object.values(this.shardQueues).some((q) => q?.sqsUrl || q?.dlqUrl)
        );
        this.dynamo = options.dynamoClient || (this.driver === "dynamodb" ? createDynamoDbRpcClient({ env }) : null);
        this.sqs = options.sqsClient || (hasAnySqs ? createSqsRpcClient({ env }) : null);
        this.pgClient = options.pgClient || null;

        this.eventsById = new Map();
        this.sessionEvents = new Map();
        this.latestBySessionQuestion = new Map();
        this.dlqEvents = [];
    }

    isJournalConfigured() {
        return this.driver === "dynamodb" || (this.driver === "postgres" && Boolean(this.pgClient)) || this.driver === "memory";
    }

    getDurabilityDescription() {
        if (this.driver === "dynamodb") {
            return "CENTRAL_DYNAMODB_JOURNAL";
        }
        if (this.driver === "postgres" && this.pgClient) {
            return "COORDINATOR_POSTGRES_JOURNAL";
        }
        if (this.driver === "memory") {
            return "IN_MEMORY_TEST_JOURNAL";
        }
        return "SHARD_RDS_ONLY_NO_CENTRAL_JOURNAL";
    }

    resolveShardQueues(shardId) {
        const direct = this.shardQueues[shardId] || this.shardQueues[normalizeShardKey(shardId)];
        return {
            sqsUrl: direct?.sqsUrl || this.sqsQueueUrl || null,
            dlqUrl: direct?.dlqUrl || this.dlqQueueUrl || null
        };
    }

    buildRecord(entry) {
        const nowIso = entry.serverTimestamp || new Date().toISOString();
        const eventKey = `EVENT#${entry.questionId}#${String(entry.answerVersion).padStart(12, "0")}#${entry.eventId}`;
        return {
            session_id: String(entry.sessionId),
            event_key: eventKey,
            record_kind: "EVENT",
            event_id: String(entry.eventId),
            student_id: String(entry.studentId),
            candidate_id: String(entry.candidateId),
            exam_id: String(entry.examId),
            shard_id: String(entry.shardId),
            question_id: String(entry.questionId),
            selected_answer: entry.selectedAnswer ?? null,
            answer_version: Number(entry.answerVersion),
            event_type: entry.eventType || (entry.advance ? "ANSWER_SAVE_AND_ADVANCE" : "ANSWER_DRAFT_SAVE"),
            advance: Boolean(entry.advance),
            server_timestamp: nowIso,
            client_request_id: entry.clientRequestId ? String(entry.clientRequestId) : String(entry.eventId),
            idempotency_key: entry.idempotencyKey ? String(entry.idempotencyKey) : String(entry.eventId),
            sync_status: "PENDING",
            retry_count: 0,
            created_at: nowIso
        };
    }

    async writeJournalRecord(entry) {
        const record = this.buildRecord(entry);

        if (this.driver === "dynamodb") {
            if (this.useTransactions) {
                const latestKey = `LATEST#${record.question_id}`;
                const latestRecord = {
                    ...record,
                    event_key: latestKey,
                    record_kind: "LATEST"
                };

                try {
                    await this.dynamo.call("TransactWriteItems", {
                        TransactItems: [
                            {
                                Put: {
                                    TableName: this.tableName,
                                    Item: toItem(record),
                                    ConditionExpression: "attribute_not_exists(session_id) AND attribute_not_exists(event_key)"
                                }
                            },
                            {
                                Put: {
                                    TableName: this.tableName,
                                    Item: toItem(latestRecord),
                                    ConditionExpression: "attribute_not_exists(session_id) OR answer_version < :new_ver",
                                    ExpressionAttributeValues: {
                                        ":new_ver": toAttr(Number(record.answer_version))
                                    }
                                }
                            }
                        ]
                    });
                    this._cacheRecord(record);
                    this._updateLatestCache(record);
                    return record;
                } catch (err) {
                    if (err.code !== "TransactionCanceledException" && err.code !== "ConditionalCheckFailedException") {
                        throw err;
                    }
                    // Either duplicate event_id or an older version arriving late: preserve immutable event if unique
                    await this.dynamo.call("PutItem", {
                        TableName: this.tableName,
                        Item: toItem(record),
                        ConditionExpression: "attribute_not_exists(session_id) AND attribute_not_exists(event_key)"
                    }).catch((putErr) => {
                        if (putErr.code !== "ConditionalCheckFailedException") throw putErr;
                    });
                    this._cacheRecord(record);
                    this._updateLatestCache(record);
                    return { ...record, idempotentJournalReplay: true };
                }
            }

            await this.dynamo.call("PutItem", {
                TableName: this.tableName,
                Item: toItem(record),
                ConditionExpression: "attribute_not_exists(session_id) AND attribute_not_exists(event_key)"
            }).catch((err) => {
                if (err.code === "ConditionalCheckFailedException") {
                    return null;
                }
                throw err;
            });
            this._cacheRecord(record);
            this._updateLatestCache(record);
            return record;
        }

        if (this.driver === "postgres" && this.pgClient) {
            const { data: existing } = await this.pgClient
                .from("gtst_answer_journal")
                .select("*")
                .eq("event_id", record.event_id)
                .maybeSingle();

            if (existing) {
                if ((existing.selected_answer ?? null) !== (record.selected_answer ?? null)) {
                    const conflict = new Error("Conflicting answer selection for existing event_id");
                    conflict.code = "MUTATION_CONFLICT";
                    conflict.status = 409;
                    throw conflict;
                }
                this._cacheRecord(existing);
                this._updateLatestCache(existing);
                return existing;
            }

            const { error } = await this.pgClient.from("gtst_answer_journal").insert({
                event_id: record.event_id,
                session_id: record.session_id,
                student_id: record.student_id,
                candidate_id: record.candidate_id,
                exam_id: record.exam_id,
                question_id: record.question_id,
                selected_answer: record.selected_answer,
                answer_version: record.answer_version,
                advance: record.advance,
                shard_id: record.shard_id,
                sync_status: "PENDING",
                server_timestamp: record.server_timestamp
            });
            if (error) throw error;
            this._cacheRecord(record);
            this._updateLatestCache(record);
            return record;
        }

        if (this.driver === "memory") {
            const existing = this.eventsById.get(record.event_id);
            if (existing) {
                if ((existing.selected_answer ?? null) !== (record.selected_answer ?? null) || existing.session_id !== record.session_id) {
                    const conflict = new Error("Conflicting answer selection for existing event_id");
                    conflict.code = "MUTATION_CONFLICT";
                    conflict.status = 409;
                    throw conflict;
                }
                return { ...existing, idempotentJournalReplay: true };
            }
            this._cacheRecord(record);
            this._updateLatestCache(record);
            return record;
        }

        return null;
    }

    _updateLatestCache(record) {
        const key = `${record.session_id}::${record.question_id}`;
        const prev = this.latestBySessionQuestion.get(key);
        if (!prev || Number(record.answer_version) >= Number(prev.answer_version)) {
            this.latestBySessionQuestion.set(key, record);
        }
    }

    _cacheRecord(record) {
        this.eventsById.set(record.event_id, record);
        const list = this.sessionEvents.get(record.session_id) || [];
        if (!list.some((r) => r.event_id === record.event_id)) {
            list.push(record);
            this.sessionEvents.set(record.session_id, list);
        }
    }

    async markJournalStatus(record, status, lastError = null) {
        if (!record) return;
        const syncedAt = status === "SYNCED" ? new Date().toISOString() : null;
        record.sync_status = status;
        record.last_error = lastError;
        if (syncedAt) record.synced_at = syncedAt;

        if (this.driver === "dynamodb" && record.event_key) {
            await this.dynamo.call("UpdateItem", {
                TableName: this.tableName,
                Key: {
                    session_id: toAttr(record.session_id),
                    event_key: toAttr(record.event_key)
                },
                UpdateExpression: "SET sync_status = :st, retry_count = :rc, last_error = :le, synced_at = :sa",
                ExpressionAttributeValues: {
                    ":st": toAttr(status),
                    ":rc": toAttr(record.retry_count || 0),
                    ":le": toAttr(lastError),
                    ":sa": toAttr(syncedAt)
                }
            }).catch(() => {});
        } else if (this.driver === "postgres" && this.pgClient) {
            await this.pgClient
                .from("gtst_answer_journal")
                .update({
                    sync_status: status,
                    retry_count: record.retry_count || 0,
                    last_error: lastError,
                    synced_at: syncedAt
                })
                .eq("event_id", record.event_id)
                .catch?.(() => {});
        }
    }

    async enqueueRetryToSqs(record, errMessage) {
        const { sqsUrl, dlqUrl } = this.resolveShardQueues(record.shard_id);
        record.retry_count = (record.retry_count || 0) + 1;
        if (record.retry_count > this.maxSyncRetries) {
            await this.markJournalStatus(record, "DLQ", errMessage);
            this.dlqEvents.push({ ...record, failedAt: new Date().toISOString() });
            if (this.sqs && dlqUrl) {
                await this.sqs.sendMessage(dlqUrl, record, {
                    messageGroupId: record.session_id,
                    deduplicationId: `${record.event_id}-dlq`
                }).catch(() => {});
            }
            return "DLQ";
        }

        await this.markJournalStatus(record, "PENDING", errMessage);
        if (this.sqs && sqsUrl) {
            await this.sqs.sendMessage(sqsUrl, record, {
                messageGroupId: record.session_id,
                deduplicationId: `${record.event_id}-r${record.retry_count}`
            }).catch(() => {});
        }
        return "QUEUED";
    }

    /**
     * Persist to journal first (if configured), then sync to shard PostgreSQL.
     * Never returns success unless the required durable write succeeded!
     */
    async persistAndSyncAnswer(entry, syncToShardFn) {
        const eventId = entry.eventId || crypto.randomUUID();
        const answerVersion = Math.max(1, Number(entry.answerVersion || 1));
        const normalizedEntry = {
            ...entry,
            eventId,
            answerVersion,
            serverTimestamp: new Date().toISOString()
        };

        let journalRecord = null;
        if (this.isJournalConfigured()) {
            journalRecord = await this.writeJournalRecord(normalizedEntry);
        }

        try {
            const shardResult = await syncToShardFn(normalizedEntry);
            if (journalRecord) {
                await this.markJournalStatus(journalRecord, "SYNCED", null);
            }
            return {
                ...shardResult,
                saved: shardResult.saved !== false,
                eventId,
                answerVersion: shardResult.answerVersion ?? answerVersion,
                durability: this.isJournalConfigured() ? "JOURNAL_AND_SHARD_RDS" : "SHARD_RDS_ONLY",
                journalConfigured: this.isJournalConfigured(),
                syncPending: false
            };
        } catch (shardErr) {
            if (shardErr.status && shardErr.status >= 400 && shardErr.status < 500) {
                if (journalRecord) {
                    await this.markJournalStatus(journalRecord, "FAILED", shardErr.code || shardErr.message);
                }
                throw shardErr;
            }

            if (!this.isJournalConfigured() || !journalRecord) {
                const unavailable = new Error(
                    "Unable to durably save your answer because the assigned shard database is temporarily unreachable."
                );
                unavailable.code = "ANSWER_DURABILITY_UNAVAILABLE";
                unavailable.status = 503;
                throw unavailable;
            }

            const queueState = await this.enqueueRetryToSqs(journalRecord, shardErr.message || "SHARD_UNREACHABLE");
            return {
                success: true,
                saved: true,
                syncPending: true,
                queueState,
                eventId,
                answerVersion,
                selectedOption: normalizedEntry.selectedAnswer ?? null,
                durability: "CENTRAL_JOURNAL_DURABLE_PENDING_RDS_SYNC",
                journalConfigured: true,
                serverTime: normalizedEntry.serverTimestamp
            };
        }
    }

    async getJournalAnswersForSession(sessionId) {
        if (!sessionId || !this.isJournalConfigured()) return [];
        let rows = [];

        if (this.driver === "dynamodb") {
            const res = await this.dynamo.call("Query", {
                TableName: this.tableName,
                KeyConditionExpression: "session_id = :sid",
                ExpressionAttributeValues: { ":sid": toAttr(String(sessionId)) },
                ConsistentRead: true
            });
            rows = (res.Items || []).map(fromItem).filter(Boolean);
        } else if (this.driver === "postgres" && this.pgClient) {
            const { data, error } = await this.pgClient
                .from("gtst_answer_journal")
                .select("*")
                .eq("session_id", String(sessionId));
            if (!error && Array.isArray(data)) rows = data;
        } else if (this.driver === "memory") {
            rows = [...(this.sessionEvents.get(String(sessionId)) || [])];
        }

        const latestByQuestion = new Map();
        for (const r of rows) {
            if (r.sync_status === "FAILED") continue;
            const prev = latestByQuestion.get(r.question_id);
            if (!prev || Number(r.answer_version) >= Number(prev.answer_version)) {
                latestByQuestion.set(r.question_id, r);
            }
        }

        return Array.from(latestByQuestion.values()).map((r) => ({
            questionId: r.question_id,
            selectedOption: r.selected_answer ?? null,
            isAttempted: r.selected_answer !== null && r.selected_answer !== undefined,
            answerVersion: Number(r.answer_version),
            eventId: r.event_id,
            syncStatus: r.sync_status,
            serverTimestamp: r.server_timestamp
        }));
    }

    getQueueTelemetry(shardId = null) {
        const now = Date.now();
        let queueBacklog = 0;
        let maxLagMs = 0;

        for (const rec of this.eventsById.values()) {
            if (shardId && normalizeShardKey(rec.shard_id) !== normalizeShardKey(shardId) && rec.shard_id !== shardId) {
                continue;
            }
            if (rec.sync_status === "PENDING") {
                queueBacklog += 1;
                const age = Math.max(0, now - Date.parse(rec.server_timestamp || now));
                if (age > maxLagMs) maxLagMs = age;
            }
        }

        const dlqCount = shardId
            ? this.dlqEvents.filter((d) => d.shard_id === shardId || normalizeShardKey(d.shard_id) === normalizeShardKey(shardId)).length
            : this.dlqEvents.length;

        return {
            queueBacklog,
            dlqCount,
            journalSyncDelayMs: maxLagMs
        };
    }

    async reconcileShardAnswers(shardId, replayFn) {
        if (!this.isJournalConfigured()) {
            return { shardId, journalConfigured: false, pendingFound: 0, replayed: 0, failed: 0, dlq: 0 };
        }

        const targetNorm = normalizeShardKey(shardId);
        let pending = [];
        if (this.driver === "postgres" && this.pgClient) {
            const { data } = await this.pgClient
                .from("gtst_answer_journal")
                .select("*")
                .eq("shard_id", shardId)
                .eq("sync_status", "PENDING")
                .order("server_timestamp", { ascending: true });
            pending = data || [];
        } else {
            for (const rec of this.eventsById.values()) {
                const matchesShard = rec.shard_id === shardId || normalizeShardKey(rec.shard_id) === targetNorm;
                if (matchesShard && rec.sync_status === "PENDING") {
                    pending.push(rec);
                }
            }
            pending.sort((a, b) => {
                if (a.server_timestamp !== b.server_timestamp) {
                    return a.server_timestamp < b.server_timestamp ? -1 : 1;
                }
                return Number(a.answer_version) - Number(b.answer_version);
            });
        }

        let replayed = 0;
        let failed = 0;
        let dlq = 0;

        for (const rec of pending) {
            try {
                await replayFn({
                    sessionId: rec.session_id,
                    studentId: rec.student_id,
                    candidateId: rec.candidate_id,
                    examId: rec.exam_id,
                    questionId: rec.question_id,
                    selectedAnswer: rec.selected_answer,
                    answerVersion: Number(rec.answer_version),
                    advance: Boolean(rec.advance),
                    eventId: rec.event_id,
                    shardId: rec.shard_id
                });
                await this.markJournalStatus(rec, "SYNCED", null);
                replayed += 1;
            } catch (err) {
                const state = await this.enqueueRetryToSqs(rec, err.message || "REPLAY_FAILED");
                if (state === "DLQ") dlq += 1;
                else failed += 1;
            }
        }

        return {
            shardId,
            journalConfigured: true,
            pendingFound: pending.length,
            replayed,
            failed,
            dlq
        };
    }
}

module.exports = {
    AnswerJournalService
};
