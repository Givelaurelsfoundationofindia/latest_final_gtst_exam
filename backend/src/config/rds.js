const fs = require("fs");
const path = require("path");
const { Pool, types: pgTypes } = require("pg");

let sharedPool = null;
let recordingPool = null;

/**
 * Per-pool pg type parsers matching PostgREST JSON serialization:
 * - date (OID 1082) -> 'YYYY-MM-DD' string
 * - timestamptz / timestamp (OID 1184 / 1114) -> ISO 8601 UTC string
 * - numeric / int8 (OID 1700 / 20) -> JS number
 */
function createPostgrestCompatibleTypes() {
    return {
        getTypeParser(oid, format) {
            if (oid === 1082) return (val) => val;
            if (oid === 1184 || oid === 1114) {
                return (val) => (val === null ? null : new Date(val).toISOString());
            }
            if (oid === 1700 || oid === 20) {
                return (val) => (val === null ? null : Number(val));
            }
            return pgTypes.getTypeParser(oid, format);
        }
    };
}

/**
 * Resolves AWS RDS SSL configuration. Production requires certificate
 * verification against backend/certs/global-bundle.pem (or RDS_SSL_CA_PATH).
 */
function resolveRdsSslConfig(env = process.env) {
    if (env.RDS_SSL === "false" || env.DB_SSL === "false") {
        if (env.NODE_ENV === "production") {
            throw new Error("Refusing to disable RDS TLS in production");
        }
        return false;
    }

    const rejectUnauthorized = env.RDS_SSL_REJECT_UNAUTHORIZED !== "false";
    const candidates = [
        env.RDS_SSL_CA_PATH,
        path.resolve(__dirname, "../../certs/global-bundle.pem"),
        path.resolve(process.cwd(), "certs/global-bundle.pem")
    ].filter(Boolean);

    for (const caPath of candidates) {
        if (fs.existsSync(caPath)) {
            return { rejectUnauthorized, ca: fs.readFileSync(caPath, "utf8") };
        }
    }

    if (rejectUnauthorized) {
        throw new Error(
            "RDS TLS root CA bundle not found (expected backend/certs/global-bundle.pem or RDS_SSL_CA_PATH)"
        );
    }

    return { rejectUnauthorized: false };
}

function isSupabaseSessionPoolerUrl(databaseUrl) {
    if (!databaseUrl) return false;
    try {
        const parsed = new URL(databaseUrl);
        const host = parsed.hostname.toLowerCase();
        const port = parsed.port || "5432";
        return host.endsWith(".pooler.supabase.com") && port === "5432";
    } catch {
        return false;
    }
}

function buildPoolConfig(env = process.env) {
    const types = createPostgrestCompatibleTypes();
    const ssl = resolveRdsSslConfig(env);
    const databaseUrl = env.EXAM_DATABASE_URL || env.DATABASE_URL;
    const defaultMax = isSupabaseSessionPoolerUrl(databaseUrl) ? 8 : 20;
    const max = Number(env.RDS_POOL_MAX || defaultMax);
    const idleTimeoutMillis = Number(env.RDS_IDLE_TIMEOUT_MS || 30000);
    const connectionTimeoutMillis = Number(env.RDS_CONNECT_TIMEOUT_MS || 10000);
    const queryTimeout = Number(env.RDS_QUERY_TIMEOUT_MS || 15000);
    const statementTimeout = Number(env.RDS_STATEMENT_TIMEOUT_MS || 15000);

    const base = {
        ssl,
        max: Number.isFinite(max) && max > 0 ? max : defaultMax,
        idleTimeoutMillis,
        connectionTimeoutMillis,
        query_timeout: queryTimeout,
        statement_timeout: statementTimeout,
        types
    };

    if (databaseUrl) {
        return { ...base, connectionString: databaseUrl };
    }

    const host = env.RDS_HOST;
    const user = env.RDS_USER;
    const password = env.RDS_PASSWORD;
    const database = env.RDS_DATABASE || env.RDS_TARGET_DB || "gtst_plus_snapshot";
    const port = Number(env.RDS_PORT || 5432);

    if (!host || !user || !password) {
        throw new Error(
            "AWS RDS configuration incomplete: set EXAM_DATABASE_URL (or DATABASE_URL), or RDS_HOST, RDS_USER, and RDS_PASSWORD"
        );
    }

    return { ...base, host, port, user, password, database };
}

function getRdsPool() {
    if (sharedPool) return sharedPool;
    const pool = new Pool(buildPoolConfig());
    pool.on("error", (err) => {
        // Never print connection strings or credentials.
        console.error("[RDS pool] Unexpected idle client error:", err.code || err.message || "unknown error");
    });
    sharedPool = pool;
    return sharedPool;
}

async function checkRdsHealth(poolOverride = null) {
    const pool = poolOverride || getRdsPool();
    const started = Date.now();
    await pool.query("SELECT 1 AS ok");
    return {
        ok: true,
        latencyMs: Date.now() - started,
        totalCount: pool.totalCount ?? null,
        idleCount: pool.idleCount ?? null,
        waitingCount: pool.waitingCount ?? null
    };
}

async function closeRdsPool() {
    if (!sharedPool) return;
    const closing = sharedPool;
    sharedPool = null;
    await closing.end();
}

function extractDbUserFromConfig(env = process.env) {
    const examUrl = env.EXAM_DATABASE_URL || env.DATABASE_URL;
    if (examUrl) {
        try {
            return decodeURIComponent(new URL(examUrl).username || "").trim();
        } catch {
            // ignore parse failure
        }
    }
    return String(env.RDS_USER || "gtst_app_user").trim();
}

function hasRecordingRdsConfig(env = process.env) {
    if (env.RECORDING_DATABASE_URL || env.RDS_RECORDING_DATABASE_URL) {
        return true;
    }
    return Boolean(
        env.RDS_RECORDING_USER &&
        env.RDS_RECORDING_PASSWORD &&
        (env.RDS_HOST || env.EXAM_DATABASE_URL || env.DATABASE_URL)
    );
}

function buildRecordingPoolConfig(env = process.env) {
    const types = createPostgrestCompatibleTypes();
    const ssl = resolveRdsSslConfig(env);
    const max = Number(env.RDS_RECORDING_POOL_MAX || 15);
    const idleTimeoutMillis = Number(env.RDS_IDLE_TIMEOUT_MS || 30000);
    const connectionTimeoutMillis = Number(env.RDS_CONNECT_TIMEOUT_MS || 10000);
    const queryTimeout = Number(env.RDS_QUERY_TIMEOUT_MS || 15000);
    const statementTimeout = Number(env.RDS_STATEMENT_TIMEOUT_MS || 15000);

    const base = {
        ssl,
        max: Number.isFinite(max) && max > 0 ? max : 15,
        idleTimeoutMillis,
        connectionTimeoutMillis,
        query_timeout: queryTimeout,
        statement_timeout: statementTimeout,
        types
    };

    const recUrl = env.RECORDING_DATABASE_URL || env.RDS_RECORDING_DATABASE_URL;
    let resolvedUser = "";
    let cfg;

    if (recUrl) {
        try {
            resolvedUser = decodeURIComponent(new URL(recUrl).username || "").trim();
        } catch {
            const err = new Error("RECORDING_DATABASE_URL is invalid");
            err.code = "RECORDING_DB_INVALID_URL";
            throw err;
        }
        cfg = { ...base, connectionString: recUrl };
    } else {
        resolvedUser = String(env.RDS_RECORDING_USER || "").trim();
        const password = env.RDS_RECORDING_PASSWORD;
        let host = env.RDS_HOST;
        let port = Number(env.RDS_PORT || 5432);
        let database = env.RDS_DATABASE || env.RDS_TARGET_DB || "gtst_plus_snapshot";

        const fallbackUrl = env.EXAM_DATABASE_URL || env.DATABASE_URL;
        if (!host && fallbackUrl) {
            try {
                const parsed = new URL(fallbackUrl);
                host = parsed.hostname;
                if (parsed.port) port = Number(parsed.port);
                if (parsed.pathname && parsed.pathname !== "/") {
                    database = decodeURIComponent(parsed.pathname.slice(1));
                }
            } catch {
                // ignore
            }
        }

        if (!host || !resolvedUser || !password) {
            const err = new Error(
                "Recording RDS configuration incomplete: set RECORDING_DATABASE_URL, or RDS_HOST + RDS_RECORDING_USER + RDS_RECORDING_PASSWORD"
            );
            err.code = "RECORDING_DB_NOT_CONFIGURED";
            throw err;
        }

        cfg = { ...base, host, port, user: resolvedUser, password, database };
    }

    const appUser = extractDbUserFromConfig(env);
    if (
        String(env.NODE_ENV || "").trim().toLowerCase() === "production" &&
        (!resolvedUser || resolvedUser === appUser || resolvedUser === "gtst_app_user")
    ) {
        const err = new Error(
            `Recording DB pool must use dedicated least-privilege role (not shared "${appUser || "gtst_app_user"}")`
        );
        err.code = "RECORDING_DB_ROLE_SEPARATION_ERROR";
        throw err;
    }

    return cfg;
}

function getRecordingRdsPool() {
    if (recordingPool) return recordingPool;
    const pool = new Pool(buildRecordingPoolConfig());
    pool.on("error", (err) => {
        console.error("[Recording RDS pool] Unexpected idle client error:", err.code || err.message || "unknown error");
    });
    recordingPool = pool;
    return recordingPool;
}

async function checkRecordingRdsHealth(poolOverride = null) {
    return checkRdsHealth(poolOverride || getRecordingRdsPool());
}

async function closeRecordingRdsPool() {
    if (!recordingPool) return;
    const closing = recordingPool;
    recordingPool = null;
    await closing.end();
}

module.exports = {
    buildPoolConfig,
    buildRecordingPoolConfig,
    createPostgrestCompatibleTypes,
    resolveRdsSslConfig,
    hasRecordingRdsConfig,
    getRdsPool,
    getRecordingRdsPool,
    checkRdsHealth,
    checkRecordingRdsHealth,
    closeRdsPool,
    closeRecordingRdsPool
};

