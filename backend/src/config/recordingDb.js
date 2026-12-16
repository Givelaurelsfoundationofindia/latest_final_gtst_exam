/**
 * Dedicated Recording Database Repository Adapter (Option A Pool Isolation).
 *
 * Uses the dedicated `gtst_recording_service` RDS pool (`RECORDING_DATABASE_URL`
 * or `RDS_RECORDING_USER` / `RDS_RECORDING_PASSWORD`) whenever RDS recording
 * credentials are configured, completely isolated from `gtst_app_user`.
 *
 * Fails closed in production if RDS is active without dedicated recording DB
 * credentials so recording paths never silently fall back to `gtst_app_user`.
 * In non-production tests without RDS (e.g. `createMemorySupabase` or offline
 * unit suites), delegates to `examSupabase`.
 */
const { hasRecordingRdsConfig, getRecordingRdsPool } = require("./rds");
const { createRdsExamRepository } = require("../database/rdsExamRepository");

let recordingClient = null;

function isProductionRdsActive(env = process.env) {
    if (String(env.NODE_ENV || "").trim().toLowerCase() !== "production") return false;
    const driver = String(env.EXAM_DB_DRIVER || "").trim().toLowerCase();
    if (driver === "rds") return true;
    if (driver === "supabase") return false;
    return Boolean(env.EXAM_DATABASE_URL || env.DATABASE_URL || env.RDS_HOST);
}

function getRecordingDb() {
    if (recordingClient) return recordingClient;

    if (hasRecordingRdsConfig()) {
        recordingClient = createRdsExamRepository({ pool: getRecordingRdsPool() });
        return recordingClient;
    }

    if (isProductionRdsActive()) {
        const err = new Error(
            "Dedicated recording RDS credentials (RECORDING_DATABASE_URL or RDS_RECORDING_USER/RDS_RECORDING_PASSWORD) are required in production; refusing to share gtst_app_user pool"
        );
        err.code = "RECORDING_DB_NOT_CONFIGURED";
        throw err;
    }

    return require("./examSupabase");
}

function resetRecordingDbCache() {
    recordingClient = null;
}

module.exports = {
    getRecordingDb,
    resetRecordingDbCache
};
