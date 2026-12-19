const { getExamSupabaseServiceClient } = require("./supabase");
const { createRdsExamRepository } = require("../database/rdsExamRepository");
const { getFailoverManager } = require("../database/DatabaseFailoverManager");
const { getDualDatabaseClient } = require("../database/DualDatabaseService");

// The exam database client — supports:
//   1. Dual-Database unified query aggregator (when both RDS and Supabase credentials exist),
//      ensuring that student status, violations, student data, live students, captured images,
//      and exam results from BOTH databases are always visible in the admin portal.
//   2. Single-writer Controlled Failover Manager between RDS & Exam Supabase for mutations.
//   3. Standalone AWS RDS PostgreSQL or Exam Supabase fallback.

let client = null;

function pointsToSameSupabaseProject(env = process.env) {
    if (env.RDS_HOST) return false;
    const dbUrl = (env.EXAM_DATABASE_URL || "").trim();
    const sbUrl = (env.EXAM_SUPABASE_URL || "").trim();
    if (!dbUrl || !sbUrl) return false;
    try {
        const sbHost = new URL(sbUrl).hostname.toLowerCase();
        const sbMatch = sbHost.match(/^([a-z0-9-]+)\.supabase\.co$/);
        if (!sbMatch) return false;
        const ref = sbMatch[1];
        const parsedDb = new URL(dbUrl);
        const dbHost = parsedDb.hostname.toLowerCase();
        const dbUser = decodeURIComponent(parsedDb.username || "").toLowerCase();
        if (dbHost === `db.${ref}.supabase.co`) return true;
        if (dbHost.endsWith(".pooler.supabase.com") && dbUser.endsWith(`.${ref}`)) return true;
    } catch {
        return false;
    }
    return false;
}

function shouldUseRds(env = process.env) {
    const driver = (env.EXAM_DB_DRIVER || "").trim().toLowerCase();
    if (driver === "rds") return true;
    if (driver === "supabase") return false;
    if (pointsToSameSupabaseProject(env)) return false;
    return Boolean(env.EXAM_DATABASE_URL || env.RDS_HOST);
}

function hasDualDatabaseConfig(env = process.env) {
    const driver = (env.EXAM_DB_DRIVER || "").trim().toLowerCase();
    if (driver === "supabase" || driver === "rds") return false;
    if (pointsToSameSupabaseProject(env)) return false;
    const hasRds = Boolean(env.RDS_HOST || env.EXAM_DATABASE_URL);
    const hasSb = Boolean(env.EXAM_SUPABASE_URL && env.EXAM_SUPABASE_SERVICE_ROLE_KEY);
    return hasRds && hasSb;
}

function getClient() {
    if (client) return client;

    // In dual-database configuration (RDS + Supabase configured), use DualDatabaseClient
    // so reads aggregate both databases seamlessly and mutations route to authoritative writer.
    if (hasDualDatabaseConfig()) {
        client = getDualDatabaseClient();
        return client;
    }

    if (process.env.ENABLE_DB_FAILOVER === "true" || (process.env.NODE_ENV === "production" && shouldUseRds())) {
        const mgr = getFailoverManager();
        return mgr.getActiveClient();
    }

    if (shouldUseRds()) {
        client = createRdsExamRepository();
        return client;
    }

    client = getExamSupabaseServiceClient();
    return client;
}

module.exports = new Proxy({}, {
    get(_target, prop) {
        if (prop === "__isRdsDriver") {
            if (process.env.ENABLE_DB_FAILOVER === "true" || (process.env.NODE_ENV === "production" && shouldUseRds())) {
                return getFailoverManager().getActiveDriver() === "rds";
            }
            return shouldUseRds();
        }
        if (prop === "getFailoverManager") return getFailoverManager;
        return getClient()[prop];
    }
});
