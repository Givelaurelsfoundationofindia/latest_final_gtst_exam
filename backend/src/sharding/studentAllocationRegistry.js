/**
 * Durable Central Student Assignment Registry (`GTST_Student_Allocation`).
 *
 * Guarantees:
 * - Partition key `student_id`, Sort key `exam_id`
 * - Atomic conditional writes prevent concurrent login requests from ever assigning
 *   the same student + exam to two different shards.
 * - Supports:
 *   1. `dynamodb`: AWS DynamoDB table `GTST_Student_Allocation` (preferred production mode)
 *   2. `postgres`: Coordinator PostgreSQL table `gtst_student_allocations` (documented fallback)
 *   3. `memory`: Atomic single-process registry (local dev / unit tests)
 */
const { createDynamoDbRpcClient, toItem, fromItem, toAttr } = require("./awsSigV4Client");

class StudentAllocationRegistry {
    constructor(options = {}) {
        const env = options.env || process.env;
        this.driver = (options.driver || env.ALLOCATION_REGISTRY_DRIVER || "memory").trim().toLowerCase();
        this.tableName = options.tableName || env.DYNAMODB_ALLOCATION_TABLE || "GTST_Student_Allocation";
        this.dynamo = options.dynamoClient || (this.driver === "dynamodb" ? createDynamoDbRpcClient({ env }) : null);
        this.pgClient = options.pgClient || null;
        this.memoryMap = new Map();
        this.sessionIndex = new Map();
        this.inFlightLocks = new Map();
    }

    normalizeRecord(raw) {
        if (!raw) return null;
        return {
            studentId: raw.student_id || raw.studentId,
            examId: raw.exam_id || raw.examId,
            candidateId: raw.candidate_id || raw.candidateId || null,
            shardId: raw.shard_id || raw.shardId,
            backendId: raw.backend_id || raw.backendId || raw.last_backend || null,
            lastBackend: raw.last_backend || raw.backend_id || raw.backendId || null,
            sessionId: raw.session_id || raw.sessionId || null,
            allocationStatus: raw.allocation_status || raw.allocationStatus || "ACTIVE",
            assignedAt: raw.assigned_at || raw.assignedAt,
            assignmentLocked: raw.assignment_locked !== false,
            recoveryStatus: raw.recovery_status || raw.recoveryStatus || "NONE",
            lastRecoveryAt: raw.last_recovery_at || raw.lastRecoveryAt || null,
            updatedAt: raw.updated_at || raw.updatedAt || raw.assigned_at || raw.assignedAt || null,
            metadata: raw.metadata || {}
        };
    }

    async getAllocation(studentId, examId) {
        if (!studentId || !examId) return null;
        const key = `${studentId}::${examId}`;

        if (this.driver === "dynamodb") {
            const res = await this.dynamo.call("GetItem", {
                TableName: this.tableName,
                Key: {
                    student_id: toAttr(String(studentId)),
                    exam_id: toAttr(String(examId))
                },
                ConsistentRead: true
            });
            const rec = this.normalizeRecord(fromItem(res.Item));
            if (rec) this.memoryMap.set(key, fromItem(res.Item));
            if (rec?.sessionId) this.sessionIndex.set(rec.sessionId, key);
            return rec;
        }

        if (this.driver === "postgres" && this.pgClient) {
            const { data, error } = await this.pgClient
                .from("gtst_student_allocations")
                .select("*")
                .eq("student_id", String(studentId))
                .eq("exam_id", String(examId))
                .maybeSingle();
            if (error) throw error;
            const rec = this.normalizeRecord(data);
            if (rec?.sessionId) this.sessionIndex.set(rec.sessionId, key);
            return rec;
        }

        return this.normalizeRecord(this.memoryMap.get(key) || null);
    }

    async getAllocationBySessionId(sessionId) {
        if (!sessionId) return null;
        const cachedKey = this.sessionIndex.get(sessionId);
        if (cachedKey) {
            const [studentId, examId] = cachedKey.split("::");
            const found = await this.getAllocation(studentId, examId);
            if (found) return found;
        }

        if (this.driver === "postgres" && this.pgClient) {
            const { data, error } = await this.pgClient
                .from("gtst_student_allocations")
                .select("*")
                .eq("session_id", sessionId)
                .maybeSingle();
            if (error) throw error;
            return this.normalizeRecord(data);
        }

        if (this.driver === "dynamodb") {
            // Optional GSI `session_id-index` lookup when provisioned
            try {
                const res = await this.dynamo.call("Query", {
                    TableName: this.tableName,
                    IndexName: "session_id-index",
                    KeyConditionExpression: "session_id = :sid",
                    ExpressionAttributeValues: { ":sid": toAttr(String(sessionId)) },
                    Limit: 1
                });
                const first = Array.isArray(res.Items) && res.Items[0] ? fromItem(res.Items[0]) : null;
                return this.normalizeRecord(first);
            } catch {
                return null;
            }
        }

        for (const row of this.memoryMap.values()) {
            if (row.session_id === sessionId) return this.normalizeRecord(row);
        }
        return null;
    }

    /**
     * Atomically assigns `(studentId, examId)` to a healthy shard if unassigned,
     * or returns the pre-existing locked shard assignment if already allocated.
     */
    async allocateAtomically({ studentId, examId, candidateId = null, metadata = {}, selectShardFn }) {
        if (!studentId || !examId) {
            throw new Error("studentId and examId are required for shard allocation");
        }
        const compositeKey = `${studentId}::${examId}`;

        // 1. Check existing assignment first (never move assigned students)
        const existing = await this.getAllocation(studentId, examId);
        if (existing) {
            return { allocation: existing, created: false };
        }

        // Coalesce local concurrent promises on the same Node process before hitting the store
        if (this.inFlightLocks.has(compositeKey)) {
            await this.inFlightLocks.get(compositeKey).catch(() => {});
            const afterWait = await this.getAllocation(studentId, examId);
            if (afterWait) return { allocation: afterWait, created: false };
        }

        let releaseLock;
        const lockPromise = new Promise((resolve) => { releaseLock = resolve; });
        this.inFlightLocks.set(compositeKey, lockPromise);

        try {
            const recheck = await this.getAllocation(studentId, examId);
            if (recheck) return { allocation: recheck, created: false };

            const selected = await selectShardFn();
            if (!selected || !selected.shardId) {
                const err = new Error("No healthy examination shards are currently available for new allocations");
                err.code = "NO_HEALTHY_SHARD_AVAILABLE";
                err.status = 503;
                throw err;
            }

            const nowIso = new Date().toISOString();
            const record = {
                student_id: String(studentId),
                exam_id: String(examId),
                candidate_id: candidateId || null,
                shard_id: selected.shardId,
                backend_id: selected.backendId,
                last_backend: selected.backendId,
                session_id: null,
                allocation_status: "ACTIVE",
                assigned_at: nowIso,
                assignment_locked: true,
                recovery_status: "NONE",
                last_recovery_at: null,
                updated_at: nowIso,
                metadata: metadata || {}
            };

            if (this.driver === "dynamodb") {
                try {
                    await this.dynamo.call("PutItem", {
                        TableName: this.tableName,
                        Item: toItem(record),
                        ConditionExpression: "attribute_not_exists(student_id) AND attribute_not_exists(exam_id)"
                    });
                    this.memoryMap.set(compositeKey, record);
                    return { allocation: this.normalizeRecord(record), created: true };
                } catch (err) {
                    if (err.code === "ConditionalCheckFailedException") {
                        const winner = await this.getAllocation(studentId, examId);
                        if (winner) return { allocation: winner, created: false };
                    }
                    throw err;
                }
            }

            if (this.driver === "postgres" && this.pgClient) {
                const { data, error } = await this.pgClient
                    .from("gtst_student_allocations")
                    .insert(record)
                    .select("*")
                    .maybeSingle();

                if (error) {
                    if (error.code === "23505" || String(error.message || "").includes("duplicate")) {
                        const winner = await this.getAllocation(studentId, examId);
                        if (winner) return { allocation: winner, created: false };
                    }
                    throw error;
                }
                return { allocation: this.normalizeRecord(data || record), created: true };
            }

            // Atomic in-memory conditional insert
            if (this.memoryMap.has(compositeKey)) {
                return { allocation: this.normalizeRecord(this.memoryMap.get(compositeKey)), created: false };
            }
            this.memoryMap.set(compositeKey, record);
            return { allocation: this.normalizeRecord(record), created: true };
        } finally {
            this.inFlightLocks.delete(compositeKey);
            releaseLock();
        }
    }

    async bindSessionId(studentId, examId, { sessionId, candidateId = null, allocationStatus = "ACTIVE" }) {
        if (!studentId || !examId || !sessionId) return null;
        const compositeKey = `${studentId}::${examId}`;
        this.sessionIndex.set(sessionId, compositeKey);

        if (this.driver === "dynamodb") {
            const nowIso = new Date().toISOString();
            const res = await this.dynamo.call("UpdateItem", {
                TableName: this.tableName,
                Key: {
                    student_id: toAttr(String(studentId)),
                    exam_id: toAttr(String(examId))
                },
                UpdateExpression: "SET session_id = :sid, candidate_id = if_not_exists(candidate_id, :cid), allocation_status = :st, updated_at = :ua",
                ConditionExpression: "attribute_exists(student_id)",
                ExpressionAttributeValues: {
                    ":sid": toAttr(String(sessionId)),
                    ":cid": toAttr(candidateId ? String(candidateId) : null),
                    ":st": toAttr(allocationStatus),
                    ":ua": toAttr(nowIso)
                },
                ReturnValues: "ALL_NEW"
            });
            const updatedRaw = fromItem(res.Attributes);
            if (updatedRaw) this.memoryMap.set(compositeKey, updatedRaw);
            return this.normalizeRecord(updatedRaw);
        }

        if (this.driver === "postgres" && this.pgClient) {
            const patch = {
                session_id: sessionId,
                allocation_status: allocationStatus,
                updated_at: new Date().toISOString()
            };
            if (candidateId) patch.candidate_id = candidateId;
            const { data, error } = await this.pgClient
                .from("gtst_student_allocations")
                .update(patch)
                .eq("student_id", String(studentId))
                .eq("exam_id", String(examId))
                .select("*")
                .maybeSingle();
            if (error) throw error;
            return this.normalizeRecord(data);
        }

        const cur = this.memoryMap.get(compositeKey);
        if (!cur) return null;
        const next = {
            ...cur,
            session_id: sessionId,
            candidate_id: candidateId || cur.candidate_id,
            allocation_status: allocationStatus,
            updated_at: new Date().toISOString()
        };
        this.memoryMap.set(compositeKey, next);
        return this.normalizeRecord(next);
    }

    async markRecovered(studentId, examId, { replacementBackendId = null, status = "ACTIVE", recoveryStatus = "RECOVERED" } = {}) {
        const nowIso = new Date().toISOString();
        const compositeKey = `${studentId}::${examId}`;

        if (this.driver === "dynamodb") {
            const res = await this.dynamo.call("UpdateItem", {
                TableName: this.tableName,
                Key: {
                    student_id: toAttr(String(studentId)),
                    exam_id: toAttr(String(examId))
                },
                UpdateExpression: "SET last_recovery_at = :ts, allocation_status = :st, recovery_status = :rs, last_backend = :lb, updated_at = :ua",
                ConditionExpression: "attribute_exists(student_id)",
                ExpressionAttributeValues: {
                    ":ts": toAttr(nowIso),
                    ":st": toAttr(status),
                    ":rs": toAttr(recoveryStatus),
                    ":lb": toAttr(replacementBackendId || null),
                    ":ua": toAttr(nowIso)
                },
                ReturnValues: "ALL_NEW"
            });
            const updatedRaw = fromItem(res.Attributes);
            if (updatedRaw) this.memoryMap.set(compositeKey, updatedRaw);
            return this.normalizeRecord(updatedRaw);
        }

        if (this.driver === "postgres" && this.pgClient) {
            const { data, error } = await this.pgClient
                .from("gtst_student_allocations")
                .update({ last_recovery_at: nowIso, allocation_status: status, updated_at: nowIso })
                .eq("student_id", String(studentId))
                .eq("exam_id", String(examId))
                .select("*")
                .maybeSingle();
            if (error) throw error;
            return this.normalizeRecord(data);
        }

        const cur = this.memoryMap.get(compositeKey);
        if (!cur) return null;
        const next = {
            ...cur,
            last_recovery_at: nowIso,
            allocation_status: status,
            recovery_status: recoveryStatus,
            last_backend: replacementBackendId || cur.last_backend || cur.backend_id,
            updated_at: nowIso,
            metadata: {
                ...(cur.metadata || {}),
                ...(replacementBackendId ? { lastRecoveredByBackendId: replacementBackendId } : {})
            }
        };
        this.memoryMap.set(compositeKey, next);
        return this.normalizeRecord(next);
    }

    async markSubmitted(studentId, examId) {
        return await this.markRecovered(studentId, examId, { status: "SUBMITTED" });
    }

    async countActiveByShard() {
        const counts = {};
        if (this.driver === "postgres" && this.pgClient) {
            const { data, error } = await this.pgClient
                .from("gtst_student_allocations")
                .select("shard_id")
                .eq("allocation_status", "ACTIVE");
            if (!error && Array.isArray(data)) {
                for (const row of data) {
                    counts[row.shard_id] = (counts[row.shard_id] || 0) + 1;
                }
            }
            return counts;
        }
        for (const row of this.memoryMap.values()) {
            if (row.allocation_status === "ACTIVE") {
                counts[row.shard_id] = (counts[row.shard_id] || 0) + 1;
            }
        }
        return counts;
    }
}

module.exports = {
    StudentAllocationRegistry
};
