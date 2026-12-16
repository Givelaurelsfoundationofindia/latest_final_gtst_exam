/**
 * AWS Lambda — DynamoDB Streams -> Per-Shard SQS FIFO Router (`GTSTAnswerJournalStreamRouter`)
 *
 * Triggered by DynamoDB Streams (`INSERT` events with `record_kind = "EVENT"`) on
 * `GTST_Answer_Journal` in Account 1 (381183037687, `ap-southeast-2`).
 *
 * Routes each immutable answer event ONLY to its assigned shard's SQS FIFO queue
 * (`SHARD_1_SQS_URL` .. `SHARD_4_SQS_URL`) preserving FIFO order per `session_id`
 * and deduplicating by `event_id`. Returns `batchItemFailures` so partial batch
 * failures are retried cleanly by Lambda without dropping sibling records.
 */
const crypto = require("node:crypto");

// Lightweight DynamoDB AttributeValue unmarshaller (zero external SDK dependency)
function fromAttr(attr) {
    if (!attr || typeof attr !== "object") return null;
    if ("NULL" in attr) return null;
    if ("BOOL" in attr) return Boolean(attr.BOOL);
    if ("N" in attr) return Number(attr.N);
    if ("S" in attr) return attr.S;
    if ("L" in attr) return Array.isArray(attr.L) ? attr.L.map(fromAttr) : [];
    if ("M" in attr) {
        const out = {};
        for (const [k, v] of Object.entries(attr.M || {})) {
            out[k] = fromAttr(v);
        }
        return out;
    }
    return null;
}

function unmarshalStreamImage(image = {}) {
    const out = {};
    for (const [k, v] of Object.entries(image)) {
        out[k] = fromAttr(v);
    }
    return out;
}

function resolveTargetQueueUrl(shardId, env = process.env) {
    const normalized = String(shardId || "").trim().toUpperCase().replace("-", "_");
    const map = {
        SHARD_1: env.SHARD_1_SQS_URL,
        SHARD_2: env.SHARD_2_SQS_URL,
        SHARD_3: env.SHARD_3_SQS_URL,
        SHARD_4: env.SHARD_4_SQS_URL
    };
    return map[normalized] || null;
}

async function sendSqsFifoMessageDefault(queueUrl, record) {
    // Uses AWS SDK v3 in Node 22 Lambda runtime OR injected test transport
    const { SQSClient, SendMessageCommand } = require("@aws-sdk/client-sqs");
    const client = new SQSClient({ region: process.env.AWS_REGION || "ap-southeast-2" });
    return await client.send(new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify(record),
        MessageGroupId: String(record.session_id),
        MessageDeduplicationId: String(record.event_id || crypto.randomUUID())
    }));
}

async function routeStreamRecords(event, { sendSqsFn = sendSqsFifoMessageDefault, env = process.env } = {}) {
    const batchItemFailures = [];
    let routed = 0;

    for (const rec of event?.Records || []) {
        if (rec.eventName !== "INSERT") continue;
        const newImage = unmarshalStreamImage(rec.dynamodb?.NewImage || {});
        if (newImage.record_kind && newImage.record_kind !== "EVENT") {
            continue;
        }
        if (newImage.sync_status === "SYNCED") {
            continue;
        }

        const queueUrl = resolveTargetQueueUrl(newImage.shard_id, env);
        if (!queueUrl) {
            batchItemFailures.push({ itemIdentifier: rec.eventID });
            continue;
        }

        try {
            await sendSqsFn(queueUrl, {
                event_id: newImage.event_id,
                session_id: newImage.session_id,
                student_id: newImage.student_id,
                candidate_id: newImage.candidate_id,
                exam_id: newImage.exam_id,
                shard_id: newImage.shard_id,
                question_id: newImage.question_id,
                selected_answer: newImage.selected_answer ?? null,
                answer_version: Number(newImage.answer_version || 1),
                event_type: newImage.event_type || "ANSWER_SYNC",
                advance: Boolean(newImage.advance),
                server_timestamp: newImage.server_timestamp,
                client_request_id: newImage.client_request_id,
                idempotency_key: newImage.idempotency_key
            });
            routed += 1;
        } catch (err) {
            console.error("[StreamRouter] SQS dispatch failed:", rec.eventID, err.message || err);
            batchItemFailures.push({ itemIdentifier: rec.eventID });
        }
    }

    return { routed, batchItemFailures };
}

exports.handler = async (event) => {
    const { batchItemFailures } = await routeStreamRecords(event);
    return { batchItemFailures };
};

exports.routeStreamRecords = routeStreamRecords;
exports.unmarshalStreamImage = unmarshalStreamImage;
exports.resolveTargetQueueUrl = resolveTargetQueueUrl;
