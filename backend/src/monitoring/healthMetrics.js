const os = require("node:os");
const fs = require("node:fs");

const WINDOW_MS = 60_000;
const MAX_SAMPLES = 2_000;

function parseFinite(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function getThresholds(env = process.env) {
    return {
        maxCpuPercent: parseFinite(env.HEALTH_MAX_CPU_PCT, 85),
        maxMemoryPercent: parseFinite(env.HEALTH_MAX_MEM_PCT, 97),
        maxRssMb: parseFinite(env.HEALTH_MAX_RSS_MB, 1536),
        maxDbLatencyMs: parseFinite(env.HEALTH_MAX_DB_LATENCY_MS, 1000),
        maxErrorRate: parseFinite(env.HEALTH_MAX_ERROR_RATE, 0.15),
        maxDbWaitingCount: parseFinite(env.HEALTH_MAX_DB_WAITING, 5),
        maxActiveRequests: parseFinite(env.HEALTH_MAX_ACTIVE_REQUESTS, 250)
    };
}

function sampleCpuSnapshot() {
    const cpus = os.cpus() || [];
    let idle = 0;
    let total = 0;
    for (const core of cpus) {
        const t = core.times || {};
        const coreTotal = (t.user || 0) + (t.nice || 0) + (t.sys || 0) + (t.irq || 0) + (t.idle || 0);
        idle += t.idle || 0;
        total += coreTotal;
    }
    return { idle, total, cores: cpus.length || 1, ts: Date.now() };
}

class HealthAndCapacityTracker {
    constructor(options = {}) {
        this.backendId = options.backendId || process.env.BACKEND_ID || process.env.SHARD_ID || os.hostname();
        this.shardId = options.shardId || process.env.SHARD_ID || "local";
        this.activeRequests = 0;
        this.activeStudentSessions = 0;
        this.queueBacklog = 0;
        this.journalSyncDelayMs = 0;
        this.samples = [];
        this.lastCpu = sampleCpuSnapshot();
        this.cachedCpuPercent = 0;
        this.overrideMetrics = null;
        this.cloudWatchPublisher = options.cloudWatchPublisher || null;
    }

    setActiveStudentSessions(count) {
        this.activeStudentSessions = Math.max(0, Number(count) || 0);
    }

    setQueueTelemetry({ queueBacklog = 0, journalSyncDelayMs = 0 } = {}) {
        this.queueBacklog = Math.max(0, Number(queueBacklog) || 0);
        this.journalSyncDelayMs = Math.max(0, Number(journalSyncDelayMs) || 0);
    }

    setTestOverrides(overrides = null) {
        this.overrideMetrics = overrides;
    }

    requestMiddleware() {
        return (req, res, next) => {
            const startedAt = Date.now();
            this.activeRequests += 1;
            let recorded = false;

            const finalize = () => {
                if (recorded) return;
                recorded = true;
                this.activeRequests = Math.max(0, this.activeRequests - 1);
                const durationMs = Date.now() - startedAt;
                const isError = res.statusCode >= 500;
                this.recordSample(durationMs, isError);
            };

            res.on("finish", finalize);
            res.on("close", finalize);
            next();
        };
    }

    recordSample(durationMs, isError) {
        const now = Date.now();
        this.samples.push({ ts: now, durationMs, isError: Boolean(isError) });
        if (this.samples.length > MAX_SAMPLES) {
            this.samples.splice(0, this.samples.length - MAX_SAMPLES);
        }
    }

    pruneSamples(now = Date.now()) {
        const cutoff = now - WINDOW_MS;
        while (this.samples.length > 0 && this.samples[0].ts < cutoff) {
            this.samples.shift();
        }
    }

    measureCpuPercent() {
        const current = sampleCpuSnapshot();
        const totalDelta = current.total - this.lastCpu.total;
        const idleDelta = current.idle - this.lastCpu.idle;
        if (current.ts - this.lastCpu.ts >= 250 && totalDelta > 0) {
            const busyRatio = Math.max(0, Math.min(1, 1 - idleDelta / totalDelta));
            this.cachedCpuPercent = Number((busyRatio * 100).toFixed(2));
            this.lastCpu = current;
        }
        return this.cachedCpuPercent;
    }

    measureMemory() {
        const totalBytes = os.totalmem() || 1;
        let availableBytes = os.freemem() || 0;
        // On Linux EC2, /proc/meminfo MemAvailable accounts for reclaimable page cache accurately
        if (process.platform === "linux") {
            try {
                const meminfo = fs.readFileSync("/proc/meminfo", "utf8");
                const match = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m);
                if (match) availableBytes = Number(match[1]) * 1024;
            } catch {
                // Fallback to os.freemem()
            }
        }
        const usedBytes = Math.max(0, totalBytes - availableBytes);
        const systemPercent = Number(((usedBytes / totalBytes) * 100).toFixed(2));
        const proc = process.memoryUsage();
        return {
            systemPercent,
            totalMb: Math.round(totalBytes / (1024 * 1024)),
            freeMb: Math.round(availableBytes / (1024 * 1024)),
            rssMb: Math.round((proc.rss || 0) / (1024 * 1024)),
            heapUsedMb: Math.round((proc.heapUsed || 0) / (1024 * 1024)),
            heapTotalMb: Math.round((proc.heapTotal || 0) / (1024 * 1024))
        };
    }

    computeWindowStats() {
        const now = Date.now();
        this.pruneSamples(now);
        const total = this.samples.length;
        if (total === 0) {
            return {
                requestsLastMinute: 0,
                errorsLastMinute: 0,
                errorRate: 0,
                avgResponseTimeMs: 0,
                p95ResponseTimeMs: 0
            };
        }
        let errCount = 0;
        let sumMs = 0;
        const durations = [];
        for (const s of this.samples) {
            if (s.isError) errCount += 1;
            sumMs += s.durationMs;
            durations.push(s.durationMs);
        }
        durations.sort((a, b) => a - b);
        const p95Idx = Math.min(durations.length - 1, Math.floor(durations.length * 0.95));
        return {
            requestsLastMinute: total,
            errorsLastMinute: errCount,
            errorRate: Number((errCount / total).toFixed(4)),
            avgResponseTimeMs: Number((sumMs / total).toFixed(2)),
            p95ResponseTimeMs: Number(durations[p95Idx].toFixed(2))
        };
    }

    async probeDatabase(dbChecker) {
        if (this.overrideMetrics && typeof this.overrideMetrics.db === "object") {
            return {
                connected: Boolean(this.overrideMetrics.db.connected),
                latencyMs: this.overrideMetrics.db.latencyMs ?? 1,
                poolMax: this.overrideMetrics.db.poolMax ?? 20,
                totalCount: this.overrideMetrics.db.totalCount ?? 1,
                idleCount: this.overrideMetrics.db.idleCount ?? 1,
                waitingCount: this.overrideMetrics.db.waitingCount ?? 0,
                availableConnections: this.overrideMetrics.db.availableConnections ?? 19,
                driver: this.overrideMetrics.db.driver || "rds",
                error: this.overrideMetrics.db.error || null
            };
        }

        const started = Date.now();
        try {
            const info = await dbChecker();
            const poolMax = parseFinite(process.env.RDS_POOL_MAX, 20);
            const totalCount = info?.totalCount ?? 0;
            const idleCount = info?.idleCount ?? 0;
            const waitingCount = info?.waitingCount ?? 0;
            const activeConnections = Math.max(0, totalCount - idleCount);
            const availableConnections = Math.max(0, poolMax - activeConnections);
            return {
                connected: true,
                latencyMs: info?.latencyMs ?? (Date.now() - started),
                poolMax,
                totalCount,
                idleCount,
                waitingCount,
                availableConnections,
                driver: info?.driver || "rds",
                error: null
            };
        } catch (err) {
            return {
                connected: false,
                latencyMs: Date.now() - started,
                poolMax: parseFinite(process.env.RDS_POOL_MAX, 20),
                totalCount: 0,
                idleCount: 0,
                waitingCount: 0,
                availableConnections: 0,
                driver: "unknown",
                error: err?.code || err?.message || "DB_UNREACHABLE"
            };
        }
    }

    computeCapacityEvaluation(snapshot, thresholds = getThresholds()) {
        const reasons = [];
        if (!snapshot.db.connected) reasons.push("DATABASE_DISCONNECTED");
        if (snapshot.db.latencyMs > thresholds.maxDbLatencyMs) reasons.push("DB_LATENCY_EXCEEDED");
        if (snapshot.db.waitingCount > thresholds.maxDbWaitingCount) reasons.push("DB_POOL_SATURATED");
        if (snapshot.db.availableConnections <= 0 && snapshot.db.poolMax > 0) reasons.push("DB_NO_AVAILABLE_CONNECTIONS");
        if (snapshot.cpuPercent > thresholds.maxCpuPercent) reasons.push("CPU_THRESHOLD_EXCEEDED");
        if (snapshot.memory.systemPercent > thresholds.maxMemoryPercent || (thresholds.maxRssMb && snapshot.memory.rssMb > thresholds.maxRssMb)) {
            reasons.push("MEMORY_THRESHOLD_EXCEEDED");
        }
        if (snapshot.http.requestsLastMinute >= 10 && snapshot.http.errorRate > thresholds.maxErrorRate) {
            reasons.push("ERROR_RATE_EXCEEDED");
        }
        if (snapshot.activeRequests > thresholds.maxActiveRequests) reasons.push("ACTIVE_REQUESTS_EXCEEDED");

        const healthy = reasons.length === 0;
        const dbPoolUtilPct = snapshot.db.poolMax > 0
            ? Math.min(100, ((snapshot.db.poolMax - snapshot.db.availableConnections) / snapshot.db.poolMax) * 100)
            : 0;
        const normLatency = Math.min(100, (snapshot.db.latencyMs / Math.max(1, thresholds.maxDbLatencyMs)) * 100);
        const normActive = Math.min(100, (snapshot.activeRequests / Math.max(1, thresholds.maxActiveRequests)) * 100);

        const rawScore = 100 - (
            0.30 * snapshot.cpuPercent +
            0.20 * snapshot.memory.systemPercent +
            0.25 * dbPoolUtilPct +
            0.15 * normLatency +
            0.10 * normActive
        );
        const capacityScore = healthy ? Math.max(1, Math.min(100, Number(rawScore.toFixed(2)))) : 0;

        return {
            healthyForAllocation: healthy,
            capacityScore,
            disqualificationReasons: reasons,
            thresholds
        };
    }

    async collectSnapshot(dbChecker) {
        const db = await this.probeDatabase(dbChecker);
        const baseCpu = this.measureCpuPercent();
        const baseMem = this.measureMemory();
        const baseHttp = this.computeWindowStats();

        const cpuPercent = this.overrideMetrics?.cpuPercent ?? baseCpu;
        const memory = this.overrideMetrics?.memory
            ? { ...baseMem, ...this.overrideMetrics.memory }
            : baseMem;
        const http = this.overrideMetrics?.http
            ? { ...baseHttp, ...this.overrideMetrics.http }
            : baseHttp;
        const activeRequests = this.overrideMetrics?.activeRequests ?? this.activeRequests;

        const partial = {
            backendId: process.env.BACKEND_ID || this.backendId,
            shardId: process.env.SHARD_ID || this.shardId,
            serverTime: new Date().toISOString(),
            uptimeSeconds: Math.round(process.uptime()),
            activeRequests,
            activeStudentSessions: this.overrideMetrics?.activeStudentSessions ?? this.activeStudentSessions,
            queueBacklog: this.overrideMetrics?.queueBacklog ?? this.queueBacklog,
            journalSyncDelayMs: this.overrideMetrics?.journalSyncDelayMs ?? this.journalSyncDelayMs,
            cpuPercent,
            memory,
            http,
            db
        };

        const evaluation = this.computeCapacityEvaluation(partial);
        return { ...partial, ...evaluation };
    }
}

const defaultTracker = new HealthAndCapacityTracker();

module.exports = {
    HealthAndCapacityTracker,
    defaultTracker,
    getThresholds
};
