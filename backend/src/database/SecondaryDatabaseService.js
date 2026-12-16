/**
 * SecondaryDatabaseService — Manages the secondary Disaster Recovery database
 * (Exam Supabase project: udyuqjhriadbdzehzvvp), tracking readiness and latency.
 */

const { getExamSupabaseServiceClient } = require("../config/supabase");

class SecondaryDatabaseService {
    constructor() {
        this.driver = "supabase";
        this.client = null;
        this.consecutiveFailures = 0;
        this.lastHealthCheck = null;
        this.lastLatencyMs = 0;
    }

    getClient() {
        if (!this.client) {
            this.client = getExamSupabaseServiceClient();
        }
        return this.client;
    }

    async healthCheck() {
        const start = Date.now();
        try {
            const client = this.getClient();
            // Ping with a fast, lightweight query against exams table
            const { error } = await client
                .from("exams")
                .select("id")
                .limit(1);

            this.lastLatencyMs = Date.now() - start;
            if (error) {
                this.consecutiveFailures += 1;
                this.lastHealthCheck = {
                    driver: "supabase",
                    ok: false,
                    latencyMs: this.lastLatencyMs,
                    error: error.message || error,
                    checkedAt: new Date().toISOString()
                };
            } else {
                this.consecutiveFailures = 0;
                this.lastHealthCheck = {
                    driver: "supabase",
                    ok: true,
                    latencyMs: this.lastLatencyMs,
                    checkedAt: new Date().toISOString()
                };
            }
            return this.lastHealthCheck;
        } catch (err) {
            this.consecutiveFailures += 1;
            this.lastLatencyMs = Date.now() - start;
            this.lastHealthCheck = {
                driver: "supabase",
                ok: false,
                latencyMs: this.lastLatencyMs,
                error: err.message,
                checkedAt: new Date().toISOString()
            };
            return this.lastHealthCheck;
        }
    }

    getStats() {
        return {
            driver: "supabase",
            ok: this.consecutiveFailures === 0,
            consecutiveFailures: this.consecutiveFailures,
            latencyMs: this.lastLatencyMs,
            lastChecked: this.lastHealthCheck?.checkedAt || null
        };
    }
}

module.exports = { SecondaryDatabaseService };

