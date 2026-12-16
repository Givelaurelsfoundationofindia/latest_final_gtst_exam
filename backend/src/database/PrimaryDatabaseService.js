/**
 * PrimaryDatabaseService — Manages the primary AWS RDS PostgreSQL client,
 * tracking connection pool statistics, latency, and error rates.
 */

const { getRdsPool, checkRdsHealth } = require("../config/rds");
const { createRdsExamRepository } = require("./rdsExamRepository");

class PrimaryDatabaseService {
    constructor() {
        this.driver = "rds";
        this.pool = null;
        this.client = null;
        this.consecutiveFailures = 0;
        this.lastHealthCheck = null;
        this.lastLatencyMs = 0;
    }

    getClient() {
        if (!this.client) {
            this.pool = getRdsPool();
            this.client = createRdsExamRepository({ pool: this.pool });
        }
        return this.client;
    }

    async healthCheck() {
        const start = Date.now();
        try {
            const pool = this.pool || getRdsPool();
            const health = await checkRdsHealth(pool);
            this.lastLatencyMs = Date.now() - start;
            this.lastHealthCheck = {
                ...health,
                driver: "rds",
                latencyMs: this.lastLatencyMs,
                checkedAt: new Date().toISOString()
            };
            if (health.ok) {
                this.consecutiveFailures = 0;
            } else {
                this.consecutiveFailures += 1;
            }
            return this.lastHealthCheck;
        } catch (err) {
            this.consecutiveFailures += 1;
            this.lastLatencyMs = Date.now() - start;
            this.lastHealthCheck = {
                driver: "rds",
                ok: false,
                latencyMs: this.lastLatencyMs,
                error: err.message,
                checkedAt: new Date().toISOString()
            };
            return this.lastHealthCheck;
        }
    }

    getStats() {
        const pool = this.pool;
        return {
            driver: "rds",
            ok: this.consecutiveFailures === 0,
            consecutiveFailures: this.consecutiveFailures,
            latencyMs: this.lastLatencyMs,
            totalConnections: pool?.totalCount ?? 0,
            idleConnections: pool?.idleCount ?? 0,
            waitingConnections: pool?.waitingCount ?? 0,
            lastChecked: this.lastHealthCheck?.checkedAt || null
        };
    }
}

module.exports = { PrimaryDatabaseService };

