const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Client } = require("pg");

const TABLE_ORDER = [
    "admin_users",
    "exams",
    "classes",
    "subjects",
    "questions",
    "exam_candidates",
    "student_login_sessions",
    "student_presence",
    "exam_branding",
    "exam_rules",
    "exam_settings",
    "mock_videos",
    "exam_preflight",
    "exam_sessions",
    "exam_attempt_questions",
    "exam_answers",
    "exam_events",
    "exam_question_states",
    "system_check_screenshots",
    "admin_audit_logs"
];

const TABLE_PK_COLS = {
    admin_audit_logs: ["id"],
    admin_users: ["id"],
    classes: ["id"],
    exam_answers: ["id"],
    exam_attempt_questions: ["session_id", "position"],
    exam_branding: ["id"],
    exam_candidates: ["id"],
    exam_events: ["id"],
    exam_preflight: ["id"],
    exam_question_states: ["id"],
    exam_rules: ["id"],
    exam_sessions: ["id"],
    exam_settings: ["id"],
    exams: ["id"],
    mock_videos: ["id"],
    questions: ["id"],
    student_login_sessions: ["candidate_id"],
    student_presence: ["candidate_id"],
    subjects: ["id"],
    system_check_screenshots: ["id"]
};

const JSONB_COLS = new Set(["metadata"]);
const DATE_ONLY_COLS = new Set(["exam_date"]);

function rowKey(pkCols, row) {
    return pkCols.map((c) => String(row[c])).join("::");
}

function normalizeRow(colNames, row) {
    const out = {};
    for (const col of colNames) {
        const v = row[col];
        out[col] = v instanceof Date
            ? (DATE_ONLY_COLS.has(col) ? v.toISOString().slice(0, 10) : v.toISOString())
            : v;
    }
    return out;
}

function rowHash(canonical) {
    return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function tableChecksum(colNames, rows) {
    const h = crypto.createHash("sha256");
    for (const r of rows) h.update(JSON.stringify(normalizeRow(colNames, r)) + "\n");
    return h.digest("hex");
}

async function fetchPublicColumns(client) {
    const res = await client.query(`
        SELECT c.relname AS table_name, a.attname AS column_name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY c.relname, a.attnum;
    `);
    const map = {};
    for (const r of res.rows) (map[r.table_name] ||= []).push(r.column_name);
    return map;
}

function createRdsAndSupabaseClients(env = process.env) {
    const supaHost = env.SUPABASE_DB_HOST || "aws-0-ap-south-1.pooler.supabase.com";
    const supaPort = Number(env.SUPABASE_DB_PORT || 5432);
    const supaUser = env.SUPABASE_DB_USER;
    const supaPassword = env.SUPABASE_DB_PASSWORD;
    const rdsHost = env.RDS_HOST;
    const rdsPort = Number(env.RDS_PORT || 5432);
    const rdsUser = env.RDS_USER;
    const rdsPassword = env.RDS_PASSWORD;
    const rdsDatabase = env.RDS_DATABASE || "gtst_plus_snapshot";
    const caPath = env.RDS_SSL_CA_PATH || path.resolve(__dirname, "../certs/global-bundle.pem");

    if (!supaUser || !supaPassword || !rdsHost || !rdsUser || !rdsPassword) {
        throw new Error(
            "Required env vars missing: SUPABASE_DB_USER, SUPABASE_DB_PASSWORD, RDS_HOST, RDS_USER, RDS_PASSWORD"
        );
    }
    if (!fs.existsSync(caPath)) throw new Error(`RDS CA bundle missing at ${caPath}`);

    const rds = new Client({
        host: rdsHost, port: rdsPort, user: rdsUser, password: rdsPassword,
        database: rdsDatabase,
        ssl: { rejectUnauthorized: true, ca: fs.readFileSync(caPath, "utf8") }
    });
    const supabase = new Client({
        host: supaHost, port: supaPort, user: supaUser, password: supaPassword,
        database: env.SUPABASE_DB_NAME || "postgres",
        ssl: { rejectUnauthorized: true }
    });
    return { rds, supabase };
}

async function computeTableDeltas(sourceClient, targetClient, colsByTable) {
    const tables = {};
    for (const t of TABLE_ORDER) {
        const pkCols = TABLE_PK_COLS[t];
        const orderSql = pkCols.map((c) => `"${c}"`).join(", ");
        const cols = colsByTable[t];
        const [sRes, tRes] = await Promise.all([
            sourceClient.query(`SELECT * FROM public."${t}" ORDER BY ${orderSql}`),
            targetClient.query(`SELECT * FROM public."${t}" ORDER BY ${orderSql}`)
        ]);
        const sMap = new Map(sRes.rows.map((r) => [rowKey(pkCols, r), normalizeRow(cols, r)]));
        const tMap = new Map(tRes.rows.map((r) => [rowKey(pkCols, r), normalizeRow(cols, r)]));

        const inserts = [];
        const updates = [];
        const deletes = [];

        for (const [k, sRow] of sMap.entries()) {
            const tRow = tMap.get(k);
            if (!tRow) inserts.push(sRow);
            else if (rowHash(sRow) !== rowHash(tRow)) updates.push(sRow);
        }
        for (const [k, tRow] of tMap.entries()) {
            if (!sMap.has(k)) deletes.push(tRow);
        }

        tables[t] = {
            sourceRows: sRes.rows.length,
            targetRowsBefore: tRes.rows.length,
            inserts: inserts.length,
            updates: updates.length,
            deletes: deletes.length,
            sourceSha256: tableChecksum(cols, sRes.rows),
            targetSha256Before: tableChecksum(cols, tRes.rows),
            _delta: { cols, pkCols, inserts, updates, deletes }
        };
    }
    return tables;
}

async function applyDeltas(targetClient, reportTables, { allowDeletes = false } = {}) {
    await targetClient.query("BEGIN;");
    try {
        if (allowDeletes) {
            for (const t of [...TABLE_ORDER].reverse()) {
                const { pkCols, deletes } = reportTables[t]._delta;
                for (const row of deletes) {
                    const where = pkCols.map((c, i) => `"${c}" = $${i + 1}`).join(" AND ");
                    await targetClient.query(`DELETE FROM public."${t}" WHERE ${where}`, pkCols.map((c) => row[c]));
                }
            }
        }
        for (const t of TABLE_ORDER) {
            const { cols, pkCols, inserts, updates } = reportTables[t]._delta;
            const toUpsert = [...inserts, ...updates];
            if (!toUpsert.length) continue;
            const conflictSql = pkCols.map((c) => `"${c}"`).join(", ");
            const nonPkCols = cols.filter((c) => !pkCols.includes(c));
            const setSql = nonPkCols.map((c) => `"${c}" = EXCLUDED."${c}"`).join(", ");
            const colsSql = cols.map((c) => `"${c}"`).join(", ");
            const onConflict = nonPkCols.length
                ? `ON CONFLICT (${conflictSql}) DO UPDATE SET ${setSql}`
                : `ON CONFLICT (${conflictSql}) DO NOTHING`;

            for (const row of toUpsert) {
                const params = cols.map((c) =>
                    JSONB_COLS.has(c) && row[c] != null && typeof row[c] !== "string" ? JSON.stringify(row[c]) : row[c]
                );
                const ph = cols.map((_, idx) => `$${idx + 1}`).join(", ");
                await targetClient.query(`INSERT INTO public."${t}" (${colsSql}) VALUES (${ph}) ${onConflict}`, params);
            }
        }
        await targetClient.query("COMMIT;");
    } catch (err) {
        await targetClient.query("ROLLBACK");
        throw err;
    }
}

module.exports = {
    TABLE_ORDER,
    TABLE_PK_COLS,
    tableChecksum,
    fetchPublicColumns,
    createRdsAndSupabaseClients,
    computeTableDeltas,
    applyDeltas
};

