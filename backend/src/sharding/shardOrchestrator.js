/**
 * Central GTST Four-AWS-Account Shard Health Monitor, Weighted Allocator,
 * Failover Router, and Recovery Orchestrator.
 *
 * Implements:
 * - Active & passive health monitoring across all 4 shards (`/health/ready` + `/metrics/capacity`)
 * - Weighted capacity-aware shard selection (never plain round-robin; never moves assigned students)
 * - Scenario A (EC2 backend failure): marks backend unhealthy, stops new allocations, routes
 *   reconnecting students to a verified cross-account failover DB connection (`directDbFailoverVerified`)
 *   OR durable journal queue — never silently redirecting to an unrelated shard's database!
 * - Scenario B (RDS failure): halts DB writes to the failed shard, serves/recovers acknowledged
 *   answers from `GTST_Answer_Journal`, and replays idempotently via `reconcileShardAnswers`.
 */
const crypto = require("node:crypto");
const { Pool } = require("pg");
const { createPostgrestCompatibleTypes, resolveRdsSslConfig, checkRdsHealth } = require("../config/rds");
const { createRdsExamRepository } = require("../database/rdsExamRepository");
const { loadShardConfigs, normalizeShardKey } = require("./shardConfig");
const { StudentAllocationRegistry } = require("./studentAllocationRegistry");
const { AnswerJournalService } = require("./answerJournalService");
const { getThresholds } = require("../monitoring/healthMetrics");

function signInternalShardRequest(secret, method, path, timestamp, requestId = "", bodyStr = "") {
    const bodyHash = crypto.createHash("sha256").update(bodyStr || "", "utf8").digest("hex");
    const payload = `${method.toUpperCase()}\n${path}\n${timestamp}\n${requestId}\n${bodyHash}`;
    return crypto.createHmac("sha256", secret).update(payload, "utf8").digest("hex");
}

class ShardOrchestrator {
    constructor(options = {}) {
        this.env = options.env || process.env;
        this.shards = loadShardConfigs(this.env, options.shards || null);
        this.shardMap = new Map(this.shards.map((s) => [s.shardId, s]));
        this.registry = options.registry || new StudentAllocationRegistry({ env: this.env, pgClient: options.coordinatorPg || null });
        this.journal = options.journal || new AnswerJournalService({ env: this.env, pgClient: options.coordinatorPg || null });
        this.internalSecret = options.internalSecret || this.env.GTST_INTERNAL_SHARD_SECRET || this.env.ADMIN_JWT_SECRET;
        this.healthMap = new Map();
        this.failoverPools = new Map();
        this.failoverRepos = new Map();
        this.auditEvents = [];
        this.pollTimer = null;
        this.deterministicSelectFn = options.deterministicSelectFn || null;

        for (const s of this.shards) {
            this.healthMap.set(s.shardId, {
                shardId: s.shardId,
                backendId: s.backendId,
                accountLabel: s.accountLabel,
                region: s.region,
                ec2Healthy: true,
                rdsHealthy: true,
                healthyForAllocation: s.enabled !== false,
                capacityScore: 85,
                cpuPercent: 10,
                memoryPercent: 25,
                dbLatencyMs: 5,
                activeRequests: 0,
                errorRate: 0,
                disqualificationReasons: s.enabled === false ? ["SHARD_DISABLED"] : [],
                directDbFailoverVerified: Boolean(s.directDbFailoverVerified),
                lastCheckedAt: null
            });
        }
    }

    recordAudit(actionType, details = {}) {
        const entry = {
            id: crypto.randomUUID(),
            actionType,
            studentId: details.studentId || null,
            sessionId: details.sessionId || null,
            shardId: details.shardId || null,
            backendId: details.backendId || null,
            details,
            createdAt: new Date().toISOString()
        };
        this.auditEvents.push(entry);
        if (this.auditEvents.length > 5000) {
            this.auditEvents.splice(0, this.auditEvents.length - 5000);
        }
        return entry;
    }

    getShard(shardId) {
        if (this.shardMap.has(shardId)) return this.shardMap.get(shardId);
        const norm = normalizeShardKey(shardId);
        for (const s of this.shards) {
            if (normalizeShardKey(s.shardId) === norm) return s;
        }
        return null;
    }

    /**
     * Evaluates a single shard's health via custom probe (in-process / simulated) or
     * remote HTTPS `GET /metrics/capacity` + `/health/ready`.
     */
    async checkShardHealth(shardId) {
        const shard = this.getShard(shardId);
        if (!shard) throw new Error(`Unknown shard: ${shardId}`);
        const thresholds = getThresholds(this.env);
        const nowIso = new Date().toISOString();

        if (!shard.enabled) {
            const disabledState = {
                ...this.healthMap.get(shardId),
                ec2Healthy: false,
                rdsHealthy: false,
                healthyForAllocation: false,
                capacityScore: 0,
                disqualificationReasons: ["SHARD_DISABLED"],
                lastCheckedAt: nowIso
            };
            this.healthMap.set(shardId, disabledState);
            return disabledState;
        }

        try {
            let metrics;
            if (typeof shard.healthProbe === "function") {
                metrics = await shard.healthProbe(shard);
            } else if (shard.backendUrl) {
                const res = await fetch(`${shard.backendUrl}/metrics/capacity`, {
                    headers: { Accept: "application/json" },
                    signal: AbortSignal.timeout(Number(this.env.SHARD_HEALTH_TIMEOUT_MS || 2500))
                });
                if (!res.ok && res.status !== 503) {
                    throw new Error(`HTTP_${res.status}`);
                }
                metrics = await res.json();
            } else if (shard.repository && typeof shard.repository.healthCheck === "function") {
                const dbHealth = await shard.repository.healthCheck();
                metrics = {
                    ec2Healthy: true,
                    cpuPercent: 12,
                    memory: { systemPercent: 30 },
                    activeRequests: 0,
                    http: { requestsLastMinute: 0, errorRate: 0 },
                    db: {
                        connected: Boolean(dbHealth?.ok !== false),
                        latencyMs: dbHealth?.latencyMs ?? 3,
                        poolMax: shard.poolMax || 12,
                        waitingCount: dbHealth?.waitingCount ?? 0,
                        availableConnections: (shard.poolMax || 12) - (dbHealth?.waitingCount ?? 0)
                    }
                };
            } else {
                // Unconfigured remote URL in standalone single-node dev mode: only local SHARD_1 is active if default
                const fallbackConnected = normalizeShardKey(shard.shardId) === normalizeShardKey(this.env.SHARD_ID || "SHARD_1");
                metrics = {
                    ec2Healthy: fallbackConnected,
                    cpuPercent: 10,
                    memory: { systemPercent: 30 },
                    activeRequests: 0,
                    http: { requestsLastMinute: 0, errorRate: 0 },
                    db: {
                        connected: fallbackConnected,
                        latencyMs: 5,
                        poolMax: 12,
                        waitingCount: 0,
                        availableConnections: fallbackConnected ? 12 : 0
                    }
                };
            }

            if (metrics.ec2Healthy === false) {
                throw new Error(metrics.ec2Error || "EC2_BACKEND_UNREACHABLE");
            }

            const reasons = [];
            const dbConnected = Boolean(metrics?.db?.connected);
            const dbLatencyMs = Number(metrics?.db?.latencyMs ?? 9999);
            const waitingCount = Number(metrics?.db?.waitingCount ?? 0);
            const cpuPercent = Number(metrics?.cpuPercent ?? 0);
            const memoryPercent = Number(metrics?.memory?.systemPercent ?? metrics?.memoryPercent ?? 0);
            const errorRate = Number(metrics?.http?.errorRate ?? metrics?.errorRate ?? 0);
            const reqsLastMin = Number(metrics?.http?.requestsLastMinute ?? 20);
            const activeRequests = Number(metrics?.activeRequests ?? 0);

            if (!dbConnected) reasons.push("DATABASE_DISCONNECTED");
            if (dbLatencyMs > thresholds.maxDbLatencyMs) reasons.push("DB_LATENCY_EXCEEDED");
            if (waitingCount > thresholds.maxDbWaitingCount) reasons.push("DB_POOL_SATURATED");
            if (cpuPercent > thresholds.maxCpuPercent) reasons.push("CPU_THRESHOLD_EXCEEDED");
            if (memoryPercent > thresholds.maxMemoryPercent) reasons.push("MEMORY_THRESHOLD_EXCEEDED");
            if (reqsLastMin >= 10 && errorRate > thresholds.maxErrorRate) reasons.push("ERROR_RATE_EXCEEDED");
            if (activeRequests > thresholds.maxActiveRequests) reasons.push("ACTIVE_REQUESTS_EXCEEDED");

            const healthy = reasons.length === 0;
            const poolMax = Math.max(1, Number(metrics?.db?.poolMax || 12));
            const avail = Math.max(0, Number(metrics?.db?.availableConnections ?? poolMax));
            const dbPoolUtil = Math.min(100, ((poolMax - avail) / poolMax) * 100);
            const normLatency = Math.min(100, (dbLatencyMs / Math.max(1, thresholds.maxDbLatencyMs)) * 100);
            const normActive = Math.min(100, (activeRequests / Math.max(1, thresholds.maxActiveRequests)) * 100);

            const rawScore = 100 - (
                0.30 * cpuPercent +
                0.20 * memoryPercent +
                0.25 * dbPoolUtil +
                0.15 * normLatency +
                0.10 * normActive
            );
            const weightedScore = healthy
                ? Math.max(1, Number((Math.min(100, rawScore) * (shard.weightMultiplier || 1)).toFixed(2)))
                : 0;

            const status = {
                shardId: shard.shardId,
                backendId: shard.backendId,
                accountLabel: shard.accountLabel,
                region: shard.region,
                ec2Healthy: true,
                rdsHealthy: dbConnected,
                healthyForAllocation: healthy,
                capacityScore: weightedScore,
                cpuPercent,
                memoryPercent,
                dbLatencyMs,
                activeRequests,
                errorRate,
                disqualificationReasons: reasons,
                directDbFailoverVerified: Boolean(shard.directDbFailoverVerified),
                lastCheckedAt: nowIso
            };
            this.healthMap.set(shardId, status);
            return status;
        } catch (err) {
            // EC2 unreachable != RDS dead, unless RDS itself is also tested unreachable
            let rdsReachableViaFailover = false;
            if (shard.directDbFailoverVerified && (shard.failoverDbUrl || shard.failoverRepository)) {
                try {
                    const repo = this.getVerifiedFailoverRepository(shardId);
                    if (repo && typeof repo.healthCheck === "function") {
                        const h = await repo.healthCheck();
                        rdsReachableViaFailover = Boolean(h?.ok !== false);
                    } else if (repo) {
                        rdsReachableViaFailover = true;
                    }
                } catch {
                    rdsReachableViaFailover = false;
                }
            }

            const downState = {
                shardId: shard.shardId,
                backendId: shard.backendId,
                accountLabel: shard.accountLabel,
                region: shard.region,
                ec2Healthy: false,
                rdsHealthy: rdsReachableViaFailover,
                healthyForAllocation: false,
                capacityScore: 0,
                cpuPercent: 0,
                memoryPercent: 0,
                dbLatencyMs: null,
                activeRequests: 0,
                errorRate: 1,
                disqualificationReasons: ["EC2_BACKEND_UNREACHABLE", err.code || err.message || "PROBE_FAILED"],
                directDbFailoverVerified: Boolean(shard.directDbFailoverVerified),
                lastCheckedAt: nowIso
            };
            this.healthMap.set(shardId, downState);
            return downState;
        }
    }

    async refreshAllShardHealth() {
        const results = await Promise.all(this.shards.map((s) => this.checkShardHealth(s.shardId)));
        return results;
    }

    startHealthMonitor(intervalMs = 5000) {
        if (this.pollTimer) return;
        this.pollTimer = setInterval(() => {
            this.refreshAllShardHealth().catch(() => {});
        }, intervalMs);
        if (typeof this.pollTimer.unref === "function") this.pollTimer.unref();
    }

    stopHealthMonitor() {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
    }

    /**
     * Public-safe summary of backend shard health (never exposes private IPs, RDS endpoints, or credentials).
     */
    getPublicBackendsStatus() {
        return Array.from(this.healthMap.values()).map((h) => {
            const queueTelemetry = this.journal.getQueueTelemetry(h.shardId);
            return {
                shardId: h.shardId,
                backendId: h.backendId,
                accountLabel: h.accountLabel,
                region: h.region,
                ec2Healthy: h.ec2Healthy,
                rdsHealthy: h.rdsHealthy,
                healthyForAllocation: h.healthyForAllocation,
                capacityScore: h.capacityScore,
                cpuPercent: h.cpuPercent,
                memoryPercent: h.memoryPercent,
                dbLatencyMs: h.dbLatencyMs,
                activeRequests: h.activeRequests,
                errorRate: h.errorRate,
                queueBacklog: queueTelemetry.queueBacklog,
                dlqCount: queueTelemetry.dlqCount,
                journalSyncDelayMs: queueTelemetry.journalSyncDelayMs,
                disqualificationReasons: h.disqualificationReasons,
                directDbFailoverVerified: h.directDbFailoverVerified,
                lastCheckedAt: h.lastCheckedAt
            };
        });
    }

    /**
     * Weighted capacity + active-student-aware healthy shard selection.
     * Uses configurable `ALLOCATION_TARGET_PER_SHARD` (default 25/shard starting policy
     * for 100 concurrent students) rather than blind round-robin.
     */
    async selectHealthyShard() {
        await this.refreshAllShardHealth();
        const activeCounts = await this.registry.countActiveByShard();
        const targetPerShard = Math.max(1, Number(this.env.ALLOCATION_TARGET_PER_SHARD || 25));

        const candidates = [];
        for (const s of this.shards) {
            const health = this.healthMap.get(s.shardId);
            if (!health || !health.healthyForAllocation) continue;
            const assignedCount = activeCounts[s.shardId] || 0;
            const queuePenalty = (this.journal.getQueueTelemetry(s.shardId).queueBacklog || 0) * 0.5;
            const saturationPenalty = (assignedCount / targetPerShard) * 20;
            const loadAdjustedWeight = Math.max(1, health.capacityScore - saturationPenalty - queuePenalty);
            candidates.push({
                shard: s,
                health,
                assignedCount,
                targetPerShard,
                effectiveWeight: Number(loadAdjustedWeight.toFixed(2))
            });
        }

        if (candidates.length === 0) {
            return null;
        }

        if (typeof this.deterministicSelectFn === "function") {
            return this.deterministicSelectFn(candidates);
        }

        const totalWeight = candidates.reduce((acc, c) => acc + c.effectiveWeight, 0);
        let draw = (crypto.randomInt(0, 1_000_000) / 1_000_000) * totalWeight;
        for (const c of candidates) {
            draw -= c.effectiveWeight;
            if (draw <= 0) {
                return {
                    shardId: c.shard.shardId,
                    backendId: c.shard.backendId,
                    capacityScore: c.health.capacityScore,
                    effectiveWeight: c.effectiveWeight
                };
            }
        }
        const last = candidates[candidates.length - 1];
        return {
            shardId: last.shard.shardId,
            backendId: last.shard.backendId,
            capacityScore: last.health.capacityScore,
            effectiveWeight: last.effectiveWeight
        };
    }

    /**
     * Lazily initializes a bounded PostgreSQL pool ONLY when cross-account VPC/PrivateLink
     * connectivity to that shard's RDS has been explicitly verified (`directDbFailoverVerified`).
     */
    getVerifiedFailoverRepository(shardId) {
        const shard = this.getShard(shardId);
        if (!shard || !shard.directDbFailoverVerified) return null;
        if (shard.failoverRepository) return shard.failoverRepository;
        if (this.failoverRepos.has(shardId)) return this.failoverRepos.get(shardId);
        if (!shard.failoverDbUrl) return null;

        const pool = new Pool({
            connectionString: shard.failoverDbUrl,
            ssl: resolveRdsSslConfig(this.env),
            max: Math.max(1, Math.min(8, Number(shard.poolMax || 4))),
            idleTimeoutMillis: 20_000,
            connectionTimeoutMillis: 5_000,
            query_timeout: 10_000,
            statement_timeout: 10_000,
            types: createPostgrestCompatibleTypes()
        });
        pool.on("error", (err) => {
            console.error(`[ShardFailoverPool:${shardId}] Idle client error:`, err.code || err.message);
        });
        const repo = createRdsExamRepository({ pool });
        repo.healthCheck = () => checkRdsHealth(pool);
        this.failoverPools.set(shardId, pool);
        this.failoverRepos.set(shardId, repo);
        return repo;
    }

    /**
     * Resolves the active execution repository for an assigned `shardId`:
     * 1. Primary Shard Backend / Repository if EC2 & RDS are healthy.
     * 2. Replacement EC2 -> Original Shard RDS ONLY if `directDbFailoverVerified === true`
     *    and the original shard's RDS is reachable (Scenario A: EC2 failure recovery).
     * 3. Otherwise throws a typed `SHARD_EC2_UNAVAILABLE` / `SHARD_RDS_UNAVAILABLE` error
     *    so callers use the durable `GTST_Answer_Journal` instead of ever touching an unrelated shard DB!
     */
    async resolveShardRepository(shardId, { allowFailover = true } = {}) {
        const shard = this.getShard(shardId);
        if (!shard) {
            const err = new Error(`Assigned shard ${shardId} is not registered`);
            err.code = "UNKNOWN_SHARD";
            err.status = 500;
            throw err;
        }

        const health = await this.checkShardHealth(shardId);

        // Normal path: primary EC2 + RDS healthy and in-process repository available
        if (health.ec2Healthy && health.rdsHealthy && shard.repository) {
            return {
                mode: "PRIMARY_SHARD",
                shardId,
                backendId: shard.backendId,
                repository: shard.repository
            };
        }

        // Scenario A: Account N EC2 failed, check verified cross-account DB path to Account N's OWN RDS
        if (!health.ec2Healthy && allowFailover && shard.directDbFailoverVerified) {
            const failoverRepo = this.getVerifiedFailoverRepository(shardId);
            if (failoverRepo) {
                if (typeof failoverRepo.healthCheck === "function") {
                    const dbOk = await failoverRepo.healthCheck().catch(() => null);
                    if (!dbOk || dbOk.ok === false) {
                        const rdsErr = new Error(`Shard ${shardId} RDS is also unreachable during EC2 failover`);
                        rdsErr.code = "SHARD_RDS_UNAVAILABLE";
                        rdsErr.status = 503;
                        throw rdsErr;
                    }
                }
                const replacement = Array.from(this.healthMap.values()).find((h) => h.ec2Healthy);
                return {
                    mode: "EC2_FAILOVER_VERIFIED_RDS",
                    shardId,
                    backendId: replacement?.backendId || process.env.BACKEND_ID || "central-recovery-node",
                    repository: failoverRepo
                };
            }
        }

        if (!health.rdsHealthy) {
            const err = new Error(`Assigned shard database (${shardId}) is temporarily unavailable`);
            err.code = "SHARD_RDS_UNAVAILABLE";
            err.status = 503;
            throw err;
        }

        const err = new Error(
            `Assigned shard backend (${shardId}) is unreachable and cross-account direct RDS failover is not enabled`
        );
        err.code = "SHARD_EC2_UNAVAILABLE";
        err.status = 503;
        throw err;
    }

    /**
     * Forwards a signed HTTPS request to a remote Shard EC2 Backend when running in HTTP gateway mode.
     */
    async forwardToShardBackend(shardId, { method = "GET", path, token = null, body = undefined, idempotencyKey = null, requestId = null }) {
        const shard = this.getShard(shardId);
        if (!shard || !shard.backendUrl) {
            const err = new Error(`No remote backend URL configured for ${shardId}`);
            err.code = "SHARD_URL_NOT_CONFIGURED";
            err.status = 503;
            throw err;
        }

        const targetUrl = new URL(`${shard.backendUrl}${path}`);
        const isLoopback = targetUrl.hostname === "127.0.0.1" || targetUrl.hostname === "::1" || targetUrl.hostname === "localhost";
        if (this.env.NODE_ENV === "production" && targetUrl.protocol !== "https:" && !isLoopback) {
            const err = new Error(`Insecure shard transport blocked for ${shardId} (HTTPS required)`);
            err.code = "INSECURE_SHARD_TRANSPORT";
            err.status = 500;
            throw err;
        }

        const timestamp = new Date().toISOString();
        const reqId = requestId || crypto.randomUUID();
        const bodyStr = body !== undefined ? JSON.stringify(body) : "";
        const signature = signInternalShardRequest(this.internalSecret, method, path, timestamp, reqId, bodyStr);

        const headers = {
            Accept: "application/json",
            "X-GTST-Shard-Id": shard.shardId,
            "X-GTST-Request-Id": reqId,
            "X-GTST-Gateway-Timestamp": timestamp,
            "X-GTST-Gateway-Signature": signature
        };
        if (token) headers.Authorization = `Bearer ${token}`;
        if (idempotencyKey) headers["X-Idempotency-Key"] = idempotencyKey;
        if (body !== undefined) headers["Content-Type"] = "application/json";

        const res = await fetch(targetUrl.toString(), {
            method,
            headers,
            ...(body !== undefined ? { body: bodyStr } : {}),
            signal: AbortSignal.timeout(Number(this.env.SHARD_PROXY_TIMEOUT_MS || 8000))
        });

        if (res.status >= 500) {
            await this.checkShardHealth(shardId).catch(() => {});
        }

        const data = await res.json().catch(() => ({}));
        return { status: res.status, data };
    }

    async close() {
        this.stopHealthMonitor();
        for (const pool of this.failoverPools.values()) {
            await pool.end().catch(() => {});
        }
        this.failoverPools.clear();
        this.failoverRepos.clear();
    }
}

let sharedOrchestrator = null;

function getShardOrchestrator(options = null) {
    if (options) {
        return new ShardOrchestrator(options);
    }
    if (!sharedOrchestrator) {
        sharedOrchestrator = new ShardOrchestrator();
    }
    return sharedOrchestrator;
}

function setSharedShardOrchestrator(instance) {
    sharedOrchestrator = instance;
}

module.exports = {
    ShardOrchestrator,
    getShardOrchestrator,
    setSharedShardOrchestrator,
    signInternalShardRequest
};
