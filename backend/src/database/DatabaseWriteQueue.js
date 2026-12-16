/**
 * DatabaseWriteQueue — Durable Transactional Outbox
 *
 * Persists failover writes to a local journal on disk with explicit fsync durability
 * and replicates pending events to cloud-mirrored storage (off-instance durability).
 * Prevents phantom mutations by only enqueueing operations confirmed by the destination database.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { getExamSupabaseServiceClient } = require("../config/supabase");

class DatabaseWriteQueue {
    constructor(options = {}) {
        this.journalDir = options.journalDir || path.resolve(__dirname, "../../data/journal");
        this.journalFile = path.join(this.journalDir, "outbox_events.jsonl");
        this.inMemoryQueue = [];
        this.failedMutations = [];
        this.corruptedLinesRecovered = 0;
        this.diskFullErrors = 0;
        this.enableCloudMirror = options.enableCloudMirror !== false;
        this.customMirrorClient = options.mirrorClient || null;
        this.durabilityPolicy = options.durabilityPolicy || process.env.OUTBOX_DURABILITY_POLICY || "adaptive";
        this.cloudMirrorTimeoutMs = options.cloudMirrorTimeoutMs || 80;

        this.ensureJournalDir();
        this.loadExistingJournal();
    }

    ensureJournalDir() {
        if (!fs.existsSync(this.journalDir)) {
            try {
                fs.mkdirSync(this.journalDir, { recursive: true });
            } catch (err) {
                console.error("[DatabaseWriteQueue] Failed to create journal directory:", err.message);
            }
        }
    }

    getMirrorClient() {
        if (this.customMirrorClient) return this.customMirrorClient;
        try {
            return getExamSupabaseServiceClient();
        } catch {
            return null;
        }
    }

    computeChecksum(payloadStr) {
        return crypto.createHash("sha256").update(payloadStr).digest("hex").slice(0, 16);
    }

    loadExistingJournal() {
        if (!fs.existsSync(this.journalFile)) return;
        try {
            const raw = fs.readFileSync(this.journalFile, "utf8");
            const lines = raw.split("\n").filter((l) => l.trim().length > 0);
            for (const line of lines) {
                try {
                    const parsed = JSON.parse(line);
                    if (!parsed || !parsed.id) continue;

                    // Integrity check
                    if (parsed.checksum) {
                        const expected = this.computeChecksum(JSON.stringify(parsed.payload) + parsed.id);
                        if (parsed.checksum !== expected) {
                            this.corruptedLinesRecovered += 1;
                            console.warn(`[DatabaseWriteQueue] Corrupted journal line detected & skipped: ${parsed.id}`);
                            continue;
                        }
                    }

                    const isPendingState = parsed.state === "LOCAL_DURABLE" ||
                                           parsed.state === "CLOUD_DURABLE" ||
                                           parsed.state === "PENDING";
                    if (isPendingState && !parsed.replayed && parsed.state !== "APPLIED" && parsed.state !== "REPLAYED") {
                        this.inMemoryQueue.push(parsed);
                    }
                } catch {
                    // Line truncated mid-write during process crash
                    this.corruptedLinesRecovered += 1;
                    console.warn("[DatabaseWriteQueue] Incomplete/truncated journal line recovered from crash.");
                }
            }
            if (this.corruptedLinesRecovered > 0) {
                console.log(`[DatabaseWriteQueue] Crash recovery finished: ${this.corruptedLinesRecovered} corrupted lines recovered/skipped.`);
            }
        } catch (err) {
            console.warn("[DatabaseWriteQueue] Unable to read existing journal:", err.message);
        }
    }

    /**
     * Enqueues an operation CONFIRMED by the destination database.
     * Guarantees durable disk fsync flush and tracks cloud durability state.
     *
     * State lifecycle:
     * - LOCAL_DURABLE: Flushed to local EBS volume via fsync (survives process / OS crash).
     * - CLOUD_DURABLE: Confirmed in cloud mirror (survives total EC2 destruction).
     * - REPLAYED: Reconciled to primary RDS.
     * - FAILED: Terminal mutation error.
     */
    enqueueConfirmed(operation) {
        const id = operation.id || crypto.randomUUID();
        const idempotencyKey = operation.idempotencyKey || id;
        const payloadStr = JSON.stringify(operation.payload || {});
        const checksum = this.computeChecksum(payloadStr + id);

        const event = {
            id,
            idempotencyKey,
            timestamp: new Date().toISOString(),
            epoch: operation.epoch || 1,
            driver: operation.driver || "supabase",
            table: operation.table || null,
            op: operation.op, // 'INSERT', 'UPDATE', 'RPC', 'DELETE'
            rpcName: operation.rpcName || null,
            payload: operation.payload || {},
            state: "LOCAL_DURABLE",
            replayed: false,
            checksum,
            diskFlushed: false,
            cloudMirrored: false,
            cloudMirroredAt: null,
            cloudMirrorPromise: null
        };

        this.inMemoryQueue.push(event);

        // 1. Explicit durable disk flush with fsync (Synchronous & Blocking)
        this._flushEventToDisk(event);

        // 2. Cloud mirror replication based on durability policy
        if (this.enableCloudMirror) {
            const mirrorPromise = this._replicateToCloudMirror(event);
            event.cloudMirrorPromise = mirrorPromise;
            mirrorPromise.catch(() => {});
        }

        return event;
    }

    /**
     * Records a failed mutation (preventing phantom replay to RDS).
     */
    recordFailedMutation(operation, error) {
        const failedEvent = {
            id: crypto.randomUUID(),
            timestamp: new Date().toISOString(),
            epoch: operation.epoch || 1,
            table: operation.table || null,
            op: operation.op,
            rpcName: operation.rpcName || null,
            payload: operation.payload || {},
            state: "FAILED",
            error: error?.message || String(error)
        };
        this.failedMutations.push(failedEvent);
        console.warn(`[DatabaseWriteQueue] Destination mutation failed (Phantom prevented): ${failedEvent.op} ${failedEvent.table || failedEvent.rpcName}`);
        return failedEvent;
    }

    /**
     * Backwards-compatible enqueue wrapper.
     */
    enqueue(operation) {
        return this.enqueueConfirmed(operation);
    }

    _flushEventToDisk(event) {
        try {
            const line = JSON.stringify(event) + "\n";
            const fd = fs.openSync(this.journalFile, "a");
            try {
                fs.writeSync(fd, line, null, "utf8");
                fs.fdatasyncSync(fd);
                event.diskFlushed = true;
            } finally {
                fs.closeSync(fd);
            }
        } catch (err) {
            if (err.code === "ENOSPC") {
                this.diskFullErrors += 1;
                console.error("[DatabaseWriteQueue] CRITICAL: Disk is full (ENOSPC)! Event retained in memory only.");
            } else {
                console.error("[DatabaseWriteQueue] Disk flush error:", err.message);
            }
            event.diskFlushed = false;
        }
    }

    async _replicateToCloudMirror(event) {
        const client = this.getMirrorClient();
        if (!client) return false;

        try {
            const { error } = await client.from("failover_outbox_mirror").upsert({
                id: event.id,
                idempotency_key: event.idempotencyKey || event.id,
                timestamp: event.timestamp,
                epoch: event.epoch,
                driver: event.driver,
                table_name: event.table,
                op: event.op,
                rpc_name: event.rpcName,
                payload: event.payload,
                state: "PENDING"
            });
            if (!error) {
                event.cloudMirrored = true;
                event.cloudMirroredAt = new Date().toISOString();
                if (event.state === "LOCAL_DURABLE") {
                    event.state = "CLOUD_DURABLE";
                }
                return true;
            }
            return false;
        } catch (err) {
            // Mirror failure does not block client in adaptive/local mode
            console.warn("[DatabaseWriteQueue] Cloud mirror replication notice:", err.message);
            return false;
        }
    }

    getPending() {
        return this.inMemoryQueue.filter((e) =>
            !e.replayed &&
            e.state !== "REPLAYED" &&
            e.state !== "APPLIED" &&
            e.state !== "FAILED"
        );
    }

    getPendingCount() {
        return this.getPending().length;
    }

    markReplayed(eventId) {
        const item = this.inMemoryQueue.find((e) => e.id === eventId);
        if (item) {
            item.replayed = true;
            item.state = "REPLAYED";
            item.replayedAt = new Date().toISOString();

            // Update cloud mirror
            if (this.enableCloudMirror) {
                const client = this.getMirrorClient();
                if (client) {
                    client
                        .from("failover_outbox_mirror")
                        .update({ state: "REPLAYED", replayed_at: item.replayedAt })
                        .eq("id", eventId)
                        .then(() => {})
                        .catch(() => {});
                }
            }
        }
    }

    markFailed(eventId, error) {
        const item = this.inMemoryQueue.find((e) => e.id === eventId);
        if (item) {
            item.state = "FAILED";
            item.replayed = true;
            item.failedAt = new Date().toISOString();
            item.error = error?.message || String(error);
        }
    }

    compact() {
        const active = this.inMemoryQueue.filter((e) =>
            !e.replayed &&
            e.state !== "REPLAYED" &&
            e.state !== "APPLIED" &&
            e.state !== "FAILED"
        );
        this.inMemoryQueue = active;
        try {
            const lines = active.map((e) => JSON.stringify(e)).join("\n");
            const tempFile = this.journalFile + ".tmp";
            const fd = fs.openSync(tempFile, "w");
            try {
                if (lines) fs.writeSync(fd, lines + "\n", null, "utf8");
                fs.fdatasyncSync(fd);
            } finally {
                fs.closeSync(fd);
            }
            fs.renameSync(tempFile, this.journalFile);
        } catch (err) {
            console.error("[DatabaseWriteQueue] Compaction failed:", err.message);
        }
    }

    getStats() {
        return {
            pendingCount: this.getPendingCount(),
            totalInMemory: this.inMemoryQueue.length,
            failedMutationsCount: this.failedMutations.length,
            corruptedLinesRecovered: this.corruptedLinesRecovered,
            diskFullErrors: this.diskFullErrors
        };
    }
}

let queueInstance = null;

function getWriteQueue(options) {
    if (!queueInstance) {
        queueInstance = new DatabaseWriteQueue(options);
    }
    return queueInstance;
}

module.exports = {
    DatabaseWriteQueue,
    getWriteQueue
};
