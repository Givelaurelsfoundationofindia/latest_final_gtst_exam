/**
 * Shard-Specific SQS FIFO Consumer Worker
 *
 * Runs on each Shard EC2 (Accounts 1..4) and polls ONLY its own shard's SQS FIFO
 * queue (`SHARD_SQS_URL` in Account 381183037687, assuming its shard IAM role via STS
 * for remote accounts 2..4).
 *
 * Executes idempotent, version-gated PostgreSQL UPSERT operations into the local private
 * RDS database so older retries can never overwrite newer answers:
 *   - Uses `save_versioned_exam_answer(..., p_bypass_lease := true)` RPC OR direct
 *     version-gated INSERT ... ON CONFLICT DO UPDATE WHERE answer_version < EXCLUDED.answer_version.
 *   - Never deletes the SQS message until the PostgreSQL write commits!
 */
const { createSqsRpcClient } = require("../sharding/awsSigV4Client");
const { normalizeShardKey } = require("../sharding/shardConfig");

class ShardAnswerSyncWorker {
    constructor(options = {}) {
        const env = options.env || process.env;
        this.shardId = normalizeShardKey(options.shardId || env.SHARD_ID || "SHARD_1");
        this.queueUrl = options.queueUrl || env.SHARD_SQS_URL || null;
        this.waitTimeSeconds = Number(options.waitTimeSeconds ?? env.SQS_WORKER_POLL_WAIT_SECONDS ?? 20);
        this.sqs = options.sqsClient || (this.queueUrl ? createSqsRpcClient({ env }) : null);
        this.repo = options.repository || null;
        this.onSynced = options.onSynced || null;
        this.running = false;
        this.pollTimer = null;
        this.stats = {
            processed: 0,
            staleIgnored: 0,
            replayedIdempotent: 0,
            errors: 0,
            crossShardRejected: 0
        };
    }

    async applyEventToShardDb(event) {
        const eventShard = normalizeShardKey(event?.shard_id || "");
        if (eventShard && eventShard !== this.shardId) {
            this.stats.crossShardRejected += 1;
            const mismatch = new Error(
                `Refusing cross-shard message (${eventShard}) inside ${this.shardId} worker`
            );
            mismatch.code = "CROSS_SHARD_MESSAGE_REJECTED";
            throw mismatch;
        }

        const repo = this.repo || require("../config/examSupabase");
        const { data, error } = await repo.rpc("save_versioned_exam_answer", {
            p_session_id: event.session_id,
            p_candidate_id: event.candidate_id,
            p_login_session_id: null,
            p_question_id: event.question_id,
            p_selected_option: event.selected_answer ?? null,
            p_advance: Boolean(event.advance),
            p_answer_version: Number(event.answer_version || 1),
            p_event_id: event.event_id,
            p_shard_id: this.shardId,
            p_bypass_lease: true
        });

        if (error) throw error;
        if (data?.staleVersionIgnored) this.stats.staleIgnored += 1;
        else if (data?.idempotentReplay) this.stats.replayedIdempotent += 1;
        else this.stats.processed += 1;

        return data;
    }

    async pollOnce() {
        if (!this.sqs || !this.queueUrl) {
            return { received: 0, acked: 0, failed: 0 };
        }

        const messages = await this.sqs.receiveMessages(this.queueUrl, {
            maxMessages: 10,
            waitTimeSeconds: this.waitTimeSeconds,
            visibilityTimeout: 45
        });

        let acked = 0;
        let failed = 0;

        for (const msg of messages || []) {
            try {
                const payload = typeof msg.Body === "string" ? JSON.parse(msg.Body) : msg.Body;
                const result = await this.applyEventToShardDb(payload);
                await this.sqs.deleteMessage(this.queueUrl, msg.ReceiptHandle);
                if (typeof this.onSynced === "function") {
                    await this.onSynced(payload, result).catch(() => {});
                }
                acked += 1;
            } catch (err) {
                this.stats.errors += 1;
                failed += 1;
                console.error(`[ShardWorker:${this.shardId}] Message processing failed:`, err.code || err.message);
                // Do NOT delete SQS message on failure so SQS redelivers / moves to shard DLQ after maxReceiveCount
            }
        }

        return { received: (messages || []).length, acked, failed };
    }

    start() {
        if (this.running) return;
        this.running = true;
        const loop = async () => {
            if (!this.running) return;
            await this.pollOnce().catch((err) => {
                console.error(`[ShardWorker:${this.shardId}] Poll error:`, err.message);
            });
            if (this.running) {
                this.pollTimer = setTimeout(loop, 250);
                if (typeof this.pollTimer.unref === "function") this.pollTimer.unref();
            }
        };
        void loop();
    }

    stop() {
        this.running = false;
        if (this.pollTimer) {
            clearTimeout(this.pollTimer);
            this.pollTimer = null;
        }
    }
}

if (require.main === module) {
    if (process.env.ENV_FILE_PATH) {
        require("dotenv").config({ path: process.env.ENV_FILE_PATH });
    } else {
        require("dotenv").config();
    }
    const worker = new ShardAnswerSyncWorker();
    console.log(`[ShardWorker:${worker.shardId}] Starting SQS sync consumer for ${worker.queueUrl || "(unconfigured)"}`);
    worker.start();
    process.on("SIGTERM", () => {
        worker.stop();
        process.exit(0);
    });
    process.on("SIGINT", () => {
        worker.stop();
        process.exit(0);
    });
}

module.exports = {
    ShardAnswerSyncWorker
};
