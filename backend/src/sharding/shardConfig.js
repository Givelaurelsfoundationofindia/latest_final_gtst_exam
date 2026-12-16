/**
 * Multi-Account AWS Shard Inventory & Configuration Loader (`ap-southeast-2`).
 *
 * Implements Option A Networking:
 * - Preserves all 4 existing VPCs (`172.31.x.x` overlapping CIDRs) with zero VPC peering
 *   and private RDS instances (`PubliclyAccessible = false`).
 * - Coordinator communicates with shard backends strictly over HTTPS/TLS (or localhost loopback
 *   on Account 1 where Coordinator and SHARD_1 share `3101-ec2-2` in separated processes).
 * - Uses stable internal shard identifiers `SHARD_1`, `SHARD_2`, `SHARD_3`, `SHARD_4`.
 * - Never hardcodes database passwords, private endpoints, or AWS credentials.
 */

const DEFAULT_SHARD_BLUEPRINTS = [
    {
        index: 1,
        shardId: "SHARD_1",
        awsAccountId: "381183037687",
        backendId: "3101-ec2-2",
        accountLabel: "AWS Account 1 (Central Coordinator + SHARD_1)",
        ec2InstanceId: "i-02e0571586d01db62",
        rdsIdentifier: "gtst-account2-db",
        region: "ap-southeast-2",
        defaultWeight: 0.7
    },
    {
        index: 2,
        shardId: "SHARD_2",
        awsAccountId: "188820299413",
        backendId: "Ranjith-ec2-4",
        accountLabel: "AWS Account 2 (SHARD_2)",
        ec2InstanceId: "i-0943d348b7615dea7",
        rdsIdentifier: "gtstexam-4",
        region: "ap-southeast-2",
        defaultWeight: 1.0
    },
    {
        index: 3,
        shardId: "SHARD_3",
        awsAccountId: null,
        backendId: "<ACCOUNT_3_EC2_NAME>",
        accountLabel: "AWS Account 3 (SHARD_3)",
        ec2InstanceId: null,
        rdsIdentifier: null,
        region: "ap-southeast-2",
        defaultWeight: 1.0
    },
    {
        index: 4,
        shardId: "SHARD_4",
        awsAccountId: null,
        backendId: "<ACCOUNT_4_EC2_NAME>",
        accountLabel: "AWS Account 4 (SHARD_4)",
        ec2InstanceId: null,
        rdsIdentifier: null,
        region: "ap-southeast-2",
        defaultWeight: 1.0
    }
];

function normalizeShardKey(raw) {
    if (!raw) return "";
    const trimmed = String(raw).trim();
    const m = trimmed.match(/^shard[-_]?([1-4])$/i);
    if (m) return `SHARD_${m[1]}`;
    return trimmed;
}

function loadShardConfigs(env = process.env, overrides = null) {
    if (Array.isArray(overrides) && overrides.length > 0) {
        return overrides.map((s, idx) => ({
            index: s.index || idx + 1,
            shardId: s.shardId || `SHARD_${idx + 1}`,
            awsAccountId: s.awsAccountId || null,
            backendId: s.backendId || `backend-${idx + 1}`,
            accountLabel: s.accountLabel || `AWS Account ${idx + 1}`,
            region: s.region || env.AWS_REGION || "ap-southeast-2",
            backendUrl: s.backendUrl || null,
            sqsQueueUrl: s.sqsQueueUrl || env[`SHARD_${idx + 1}_SQS_URL`] || env.ANSWER_SYNC_SQS_URL || null,
            dlqQueueUrl: s.dlqQueueUrl || env[`SHARD_${idx + 1}_DLQ_URL`] || env.ANSWER_SYNC_DLQ_URL || null,
            weightMultiplier: Number.isFinite(Number(s.weightMultiplier)) ? Number(s.weightMultiplier) : 1.0,
            failoverDbUrl: s.failoverDbUrl || null,
            directDbFailoverVerified: Boolean(s.directDbFailoverVerified),
            poolMax: Number(s.poolMax || env.SHARD_FAILOVER_POOL_MAX || 4),
            repository: s.repository || null,
            failoverRepository: s.failoverRepository || null,
            healthProbe: s.healthProbe || null,
            enabled: s.enabled !== false
        }));
    }

    if (env.GTST_SHARDS_JSON) {
        const parsed = JSON.parse(env.GTST_SHARDS_JSON);
        return loadShardConfigs(env, parsed);
    }

    return DEFAULT_SHARD_BLUEPRINTS.map((bp) => {
        const prefix = `SHARD_${bp.index}_`;
        const backendUrl = (env[`${prefix}BACKEND_URL`] || "").trim().replace(/\/+$/, "") || null;
        const failoverDbUrl = (env[`${prefix}FAILOVER_DB_URL`] || "").trim() || null;
        const directDbFailoverVerified = env[`${prefix}DIRECT_DB_FAILOVER_VERIFIED`] === "true";
        const weightRaw = Number(env[`${prefix}WEIGHT`]);

        return {
            index: bp.index,
            shardId: env[`${prefix}ID`] || bp.shardId,
            awsAccountId: env[`${prefix}AWS_ACCOUNT_ID`] || bp.awsAccountId,
            backendId: env[`${prefix}BACKEND_ID`] || bp.backendId,
            accountLabel: bp.accountLabel,
            ec2InstanceId: env[`${prefix}EC2_INSTANCE_ID`] || bp.ec2InstanceId,
            rdsIdentifier: env[`${prefix}RDS_IDENTIFIER`] || bp.rdsIdentifier,
            region: env[`${prefix}REGION`] || env.AWS_REGION || bp.region,
            backendUrl,
            sqsQueueUrl: (env[`${prefix}SQS_URL`] || env.ANSWER_SYNC_SQS_URL || "").trim() || null,
            dlqQueueUrl: (env[`${prefix}DLQ_URL`] || env.ANSWER_SYNC_DLQ_URL || "").trim() || null,
            weightMultiplier: Number.isFinite(weightRaw) && weightRaw > 0 ? weightRaw : bp.defaultWeight,
            failoverDbUrl,
            directDbFailoverVerified,
            poolMax: Number(env[`${prefix}FAILOVER_POOL_MAX`] || env.SHARD_FAILOVER_POOL_MAX || 4),
            repository: null,
            failoverRepository: null,
            healthProbe: null,
            enabled: env[`${prefix}ENABLED`] !== "false"
        };
    });
}

module.exports = {
    DEFAULT_SHARD_BLUEPRINTS,
    normalizeShardKey,
    loadShardConfigs
};
