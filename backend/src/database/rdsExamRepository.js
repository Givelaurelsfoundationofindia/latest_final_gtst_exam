const { getRdsPool, checkRdsHealth } = require("../config/rds");
const { createSupabaseServiceRepository } = require("./supabaseServiceRepository");
const { getDbActor, applyDbActorLocals, clearDbActorLocals } = require("./dbActorContext");

const IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

// Static schema & FK relation allowlist matching backend/sql/001..024.
// Only tables declared here can be queried, mutated, or joined.
const TABLE_SCHEMA = {
    admin_users: { pk: "id", jsonb: [], fks: {} },
    exams: { pk: "id", jsonb: [], fks: {} },
    classes: {
        pk: "id",
        jsonb: [],
        fks: { exams: { table: "exams", fkCol: "exam_id", refCol: "id" } }
    },
    subjects: {
        pk: "id",
        jsonb: [],
        fks: { classes: { table: "classes", fkCol: "class_id", refCol: "id" } }
    },
    questions: {
        pk: "id",
        jsonb: [],
        fks: { subjects: { table: "subjects", fkCol: "subject_id", refCol: "id" } }
    },
    question_images: {
        pk: "id",
        jsonb: [],
        fks: { questions: { table: "questions", fkCol: "question_id", refCol: "id" } }
    },
    exam_candidates: { pk: "id", jsonb: [], fks: {} },
    student_login_sessions: {
        pk: "candidate_id",
        jsonb: [],
        fks: { exam_candidates: { table: "exam_candidates", fkCol: "candidate_id", refCol: "id" } }
    },
    student_presence: {
        pk: "candidate_id",
        jsonb: [],
        fks: { exam_candidates: { table: "exam_candidates", fkCol: "candidate_id", refCol: "id" } }
    },
    exam_branding: {
        pk: "id",
        jsonb: [],
        fks: { admin_users: { table: "admin_users", fkCol: "updated_by", refCol: "id" } }
    },
    exam_rules: {
        pk: "id",
        jsonb: [],
        fks: { admin_users: { table: "admin_users", fkCol: "updated_by", refCol: "id" } }
    },
    exam_settings: {
        pk: "id",
        jsonb: [],
        fks: { admin_users: { table: "admin_users", fkCol: "updated_by", refCol: "id" } }
    },
    mock_videos: {
        pk: "id",
        jsonb: [],
        fks: { admin_users: { table: "admin_users", fkCol: "uploaded_by", refCol: "id" } }
    },
    exam_preflight: {
        pk: "id",
        jsonb: [],
        fks: {
            exam_candidates: { table: "exam_candidates", fkCol: "candidate_id", refCol: "id" },
            exams: { table: "exams", fkCol: "exam_id", refCol: "id" }
        }
    },
    exam_sessions: {
        pk: "id",
        jsonb: [],
        fks: {
            exam_candidates: { table: "exam_candidates", fkCol: "candidate_id", refCol: "id" },
            exams: { table: "exams", fkCol: "exam_id", refCol: "id" },
            classes: { table: "classes", fkCol: "class_id", refCol: "id" }
        }
    },
    exam_attempt_questions: {
        pk: "session_id",
        jsonb: [],
        fks: {
            exam_sessions: { table: "exam_sessions", fkCol: "session_id", refCol: "id" },
            questions: { table: "questions", fkCol: "question_id", refCol: "id" },
            subjects: { table: "subjects", fkCol: "subject_id", refCol: "id" }
        }
    },
    exam_answers: {
        pk: "id",
        jsonb: [],
        fks: {
            exam_sessions: { table: "exam_sessions", fkCol: "session_id", refCol: "id" },
            exam_candidates: { table: "exam_candidates", fkCol: "candidate_id", refCol: "id" },
            questions: { table: "questions", fkCol: "question_id", refCol: "id" },
            subjects: { table: "subjects", fkCol: "subject_id", refCol: "id" }
        }
    },
    exam_events: {
        pk: "id",
        jsonb: ["metadata"],
        fks: {
            exam_sessions: { table: "exam_sessions", fkCol: "session_id", refCol: "id" },
            admin_users: { table: "admin_users", fkCol: "reviewed_by", refCol: "id" }
        }
    },
    exam_question_states: {
        pk: "id",
        jsonb: [],
        fks: {
            exam_sessions: { table: "exam_sessions", fkCol: "session_id", refCol: "id" },
            questions: { table: "questions", fkCol: "question_id", refCol: "id" }
        }
    },
    system_check_screenshots: {
        pk: "id",
        jsonb: [],
        fks: {
            exam_candidates: { table: "exam_candidates", fkCol: "candidate_id", refCol: "id" },
            exams: { table: "exams", fkCol: "exam_id", refCol: "id" },
            exam_sessions: { table: "exam_sessions", fkCol: "session_id", refCol: "id" }
        }
    },
    admin_audit_logs: {
        pk: "id",
        jsonb: ["metadata"],
        fks: { admin_users: { table: "admin_users", fkCol: "admin_id", refCol: "id" } }
    },
    live_proctoring_rooms: { pk: "id", jsonb: [], fks: {} },
    live_proctoring_sessions: {
        pk: "id",
        jsonb: ["device_info", "browser_info", "browser_capabilities"],
        fks: {
            exam_candidates: { table: "exam_candidates", fkCol: "candidate_id", refCol: "id" },
            exams: { table: "exams", fkCol: "exam_id", refCol: "id" },
            live_proctoring_rooms: { table: "live_proctoring_rooms", fkCol: "room_id", refCol: "id" }
        }
    },
    live_proctoring_events: { pk: "id", jsonb: ["details"], fks: {} },
    live_proctoring_messages: { pk: "id", jsonb: [], fks: {} },
    live_proctoring_calls: { pk: "id", jsonb: [], fks: {} },
    live_proctoring_admin_actions: { pk: "id", jsonb: ["metadata"], fks: {} },
    live_proctoring_permissions: { pk: "id", jsonb: [], fks: {} },
    proctoring_screen_share_sessions: {
        pk: "id",
        jsonb: ["device_info", "browser_info", "browser_capabilities"],
        fks: {
            exam_candidates: { table: "exam_candidates", fkCol: "candidate_id", refCol: "id" },
            exams: { table: "exams", fkCol: "exam_id", refCol: "id" },
            exam_sessions: { table: "exam_sessions", fkCol: "exam_session_id", refCol: "id" },
            live_proctoring_sessions: { table: "live_proctoring_sessions", fkCol: "live_session_id", refCol: "id" }
        }
    },
    proctoring_policies: {
        pk: "id",
        jsonb: ["event_weights"],
        fks: {
            exams: { table: "exams", fkCol: "exam_id", refCol: "id" },
            admin_users: { table: "admin_users", fkCol: "updated_by", refCol: "id" }
        }
    },
    proctoring_alerts: {
        pk: "id",
        jsonb: ["metadata"],
        fks: {
            exams: { table: "exams", fkCol: "exam_id", refCol: "id" },
            exam_candidates: { table: "exam_candidates", fkCol: "candidate_id", refCol: "id" },
            exam_sessions: { table: "exam_sessions", fkCol: "exam_session_id", refCol: "id" },
            admin_users: { table: "admin_users", fkCol: "acknowledged_by", refCol: "id" }
        }
    },
    proctoring_actions: {
        pk: "id",
        jsonb: ["metadata"],
        fks: {
            exams: { table: "exams", fkCol: "exam_id", refCol: "id" },
            exam_candidates: { table: "exam_candidates", fkCol: "candidate_id", refCol: "id" },
            exam_sessions: { table: "exam_sessions", fkCol: "exam_session_id", refCol: "id" },
            admin_users: { table: "admin_users", fkCol: "admin_id", refCol: "id" }
        }
    },
    proctoring_evidence: {
        pk: "id",
        jsonb: ["metadata"],
        fks: {
            exams: { table: "exams", fkCol: "exam_id", refCol: "id" },
            exam_candidates: { table: "exam_candidates", fkCol: "candidate_id", refCol: "id" },
            exam_sessions: { table: "exam_sessions", fkCol: "exam_session_id", refCol: "id" }
        }
    },
    gtst_student_allocations: {
        pk: "id",
        jsonb: ["metadata"],
        fks: {}
    },
    gtst_answer_journal: {
        pk: "id",
        jsonb: [],
        fks: {}
    },
    gtst_shard_audit_logs: {
        pk: "id",
        jsonb: ["details"],
        fks: {}
    },
    database_writer_leases: {
        pk: "lease_key",
        jsonb: [],
        fks: {}
    },
    failover_outbox_mirror: {
        pk: "id",
        jsonb: ["payload"],
        fks: {}
    },
    exam_recordings: {
        pk: "id",
        jsonb: [],
        fks: {
            exams: { table: "exams", fkCol: "exam_id", refCol: "id" },
            exam_candidates: { table: "exam_candidates", fkCol: "student_id", refCol: "id" },
            exam_sessions: { table: "exam_sessions", fkCol: "attempt_id", refCol: "id" }
        }
    },
    recording_segments: {
        pk: "id",
        jsonb: [],
        fks: {
            exam_recordings: { table: "exam_recordings", fkCol: "recording_session_id", refCol: "recording_session_id" },
            exam_candidates: { table: "exam_candidates", fkCol: "student_id", refCol: "id" }
        }
    },
    recording_events: {
        pk: "id",
        jsonb: ["event_metadata"],
        fks: {
            exam_recordings: { table: "exam_recordings", fkCol: "recording_session_id", refCol: "recording_session_id" },
            exam_candidates: { table: "exam_candidates", fkCol: "student_id", refCol: "id" }
        }
    },
    database_writer_fence: {
        pk: "fence_key",
        jsonb: [],
        fks: {}
    },
    exam_recording_sessions: {
        pk: "id",
        jsonb: [],
        fks: {
            exams: { table: "exams", fkCol: "exam_id", refCol: "id" },
            exam_sessions: { table: "exam_sessions", fkCol: "exam_session_id", refCol: "id" },
            live_proctoring_sessions: { table: "live_proctoring_sessions", fkCol: "live_session_id", refCol: "id" },
            exam_candidates: { table: "exam_candidates", fkCol: "candidate_id", refCol: "id" }
        }
    },
    exam_recording_tracks: {
        pk: "id",
        jsonb: [],
        fks: {
            exam_recording_sessions: { table: "exam_recording_sessions", fkCol: "recording_id", refCol: "id" },
            exams: { table: "exams", fkCol: "exam_id", refCol: "id" },
            exam_candidates: { table: "exam_candidates", fkCol: "candidate_id", refCol: "id" },
            exam_sessions: { table: "exam_sessions", fkCol: "exam_session_id", refCol: "id" }
        }
    },
    exam_recording_segments: {
        pk: "id",
        jsonb: ["codec_info"],
        fks: {
            exam_recording_sessions: { table: "exam_recording_sessions", fkCol: "recording_id", refCol: "id" },
            exam_recording_tracks: { table: "exam_recording_tracks", fkCol: "track_record_id", refCol: "id" },
            exams: { table: "exams", fkCol: "exam_id", refCol: "id" },
            exam_sessions: { table: "exam_sessions", fkCol: "exam_session_id", refCol: "id" },
            exam_candidates: { table: "exam_candidates", fkCol: "candidate_id", refCol: "id" }
        }
    },
    recording_upload_jobs: {
        pk: "id",
        jsonb: [],
        fks: {
            exam_recording_sessions: { table: "exam_recording_sessions", fkCol: "recording_id", refCol: "id" },
            exam_recording_segments: { table: "exam_recording_segments", fkCol: "segment_id", refCol: "id" },
            exam_candidates: { table: "exam_candidates", fkCol: "candidate_id", refCol: "id" },
            exams: { table: "exams", fkCol: "exam_id", refCol: "id" },
            exam_sessions: { table: "exam_sessions", fkCol: "exam_session_id", refCol: "id" }
        }
    },
    recording_audit_logs: {
        pk: "id",
        jsonb: ["details"],
        fks: {
            exam_recording_sessions: { table: "exam_recording_sessions", fkCol: "recording_id", refCol: "id" },
            exam_recording_segments: { table: "exam_recording_segments", fkCol: "segment_id", refCol: "id" },
            exams: { table: "exams", fkCol: "exam_id", refCol: "id" },
            exam_candidates: { table: "exam_candidates", fkCol: "candidate_id", refCol: "id" }
        }
    }
};

const SET_RETURNING_RPCS = new Set([
    "admin_exam_attempt_progress",
    "admin_monitoring_event_summary"
]);

function quoteIdent(name) {
    if (!IDENTIFIER_RE.test(name)) {
        throw new Error(`Invalid SQL identifier: ${name}`);
    }
    return `"${name}"`;
}

function assertKnownTable(tableName) {
    if (!Object.prototype.hasOwnProperty.call(TABLE_SCHEMA, tableName)) {
        throw new Error(`Unsupported table: ${tableName}`);
    }
    return TABLE_SCHEMA[tableName];
}

function parseSelectFields(selectStr) {
    const trimmed = String(selectStr || "*").trim();
    if (!trimmed) return { columns: ["*"], relations: [] };

    const items = [];
    let current = "";
    let depth = 0;

    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i];
        if (ch === "(") depth += 1;
        else if (ch === ")") depth -= 1;
        if (ch === "," && depth === 0) {
            if (current.trim()) items.push(current.trim());
            current = "";
        } else {
            current += ch;
        }
    }
    if (current.trim()) items.push(current.trim());

    const columns = [];
    const relations = [];

    for (const item of items) {
        const openIdx = item.indexOf("(");
        if (openIdx === -1) {
            if (item === "*") {
                columns.push("*");
            } else {
                quoteIdent(item);
                columns.push(item);
            }
            continue;
        }
        const closeIdx = item.lastIndexOf(")");
        if (closeIdx <= openIdx) {
            throw new Error(`Malformed select relation: ${item}`);
        }
        const relHeader = item.slice(0, openIdx).trim();
        const innerBody = item.slice(openIdx + 1, closeIdx);
        const [rawRelName, modifier] = relHeader.split("!");
        const relName = rawRelName.trim();
        quoteIdent(relName);
        relations.push({
            relName,
            inner: modifier === "inner",
            spec: parseSelectFields(innerBody)
        });
    }

    return { columns, relations };
}

function splitTopLevelCommas(str) {
    const parts = [];
    let current = "";
    let depth = 0;
    let inQuotes = false;
    for (let i = 0; i < str.length; i++) {
        const ch = str[i];
        if (ch === '"' && str[i - 1] !== "\\") {
            inQuotes = !inQuotes;
        } else if (!inQuotes) {
            if (ch === "(") depth += 1;
            else if (ch === ")") depth -= 1;
            else if (ch === "," && depth === 0) {
                parts.push(current.trim());
                current = "";
                continue;
            }
        }
        current += ch;
    }
    if (current.trim()) parts.push(current.trim());
    return parts;
}

function formatPgError(err) {
    if (!err) return null;
    return {
        message: err.message || "Database query failed",
        code: err.code || undefined,
        details: err.detail || undefined,
        hint: err.hint || undefined
    };
}

function normalizeParamValue(tableName, columnName, value) {
    if (value === undefined) return undefined;
    if (value === null) return null;
    const schema = TABLE_SCHEMA[tableName];
    if (schema?.jsonb?.includes(columnName) && typeof value !== "string") {
        return JSON.stringify(value);
    }
    return value;
}

const tableColumnCache = new Map();

async function getTableColumns(pool, tableName) {
    if (!pool || typeof pool.query !== "function") return null;
    if (tableColumnCache.has(tableName)) {
        return tableColumnCache.get(tableName);
    }
    try {
        const res = await pool.query(
            "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1",
            [tableName]
        );
        if (res.rows && res.rows.length > 0) {
            const set = new Set(res.rows.map((r) => r.column_name));
            tableColumnCache.set(tableName, set);
            return set;
        }
    } catch {
        // Fall back gracefully if table cannot be inspected
    }
    return null;
}

class RdsQueryBuilder {
    constructor(pool, tableName, builderOptions = {}) {
        this.pool = pool;
        this.tableName = tableName;
        this.isTransactionClient = Boolean(builderOptions.isTransactionClient);
        this.actorContext = builderOptions.actorContext || null;
        this.initError = null;
        try {
            this.tableSchema = assertKnownTable(tableName);
        } catch (err) {
            this.tableSchema = null;
            this.initError = err;
        }
        this.op = "select";
        this.selectStr = "*";
        this.selectOpts = {};
        this.wantsReturnSelect = false;
        this.payload = null;
        this.upsertOpts = null;
        this.filters = [];
        this.orFilters = [];
        this.orders = [];
        this.limitCount = null;
        this.rangeStart = null;
        this.rangeEnd = null;
        this.expectSingle = null;
    }

    select(columns = "*", options = {}) {
        if (this.op !== "select") this.wantsReturnSelect = true;
        this.selectStr = columns || "*";
        this.selectOpts = options || {};
        return this;
    }

    insert(rows) { this.op = "insert"; this.payload = rows; return this; }
    upsert(rows, options = {}) { this.op = "upsert"; this.payload = rows; this.upsertOpts = options || {}; return this; }
    update(values) { this.op = "update"; this.payload = values; return this; }
    delete() { this.op = "delete"; return this; }

    eq(column, value) { this.filters.push({ type: "cmp", op: "=", column, value }); return this; }
    neq(column, value) { this.filters.push({ type: "cmp", op: "<>", column, value }); return this; }
    gt(column, value) { this.filters.push({ type: "cmp", op: ">", column, value }); return this; }
    gte(column, value) { this.filters.push({ type: "cmp", op: ">=", column, value }); return this; }
    lt(column, value) { this.filters.push({ type: "cmp", op: "<", column, value }); return this; }
    lte(column, value) { this.filters.push({ type: "cmp", op: "<=", column, value }); return this; }
    like(column, pattern) { this.filters.push({ type: "cmp", op: "LIKE", column, value: pattern }); return this; }
    ilike(column, pattern) { this.filters.push({ type: "cmp", op: "ILIKE", column, value: pattern }); return this; }
    is(column, value) { this.filters.push({ type: "is", column, value }); return this; }
    in(column, values) { this.filters.push({ type: "in", column, values: Array.isArray(values) ? values : [] }); return this; }

    or(expression, options = {}) {
        this.orFilters.push({ expression, foreignTable: options?.foreignTable || null });
        return this;
    }

    order(column, options = {}) {
        this.orders.push({ column, ascending: options?.ascending !== false });
        return this;
    }

    limit(n) { this.limitCount = Number(n); return this; }
    range(from, to) { this.rangeStart = Number(from); this.rangeEnd = Number(to); return this; }
    single() { this.expectSingle = "single"; return this; }
    maybeSingle() { this.expectSingle = "maybeSingle"; return this; }

    then(resolve, reject) {
        return this.execute().then(resolve, reject);
    }

    buildSelectTreeAndJoins() {
        const parsed = parseSelectFields(this.selectStr);
        let aliasCounter = 0;
        const rootAlias = "t0";
        const joinClauses = [];
        const aliasByPath = new Map([["", { alias: rootAlias, table: this.tableName }]]);
        const selectExprs = [];
        const relationNodes = [];

        const walkNode = (nodeSpec, parentAlias, parentTable, parentPath, targetBucket) => {
            const cols = nodeSpec.columns;
            if (cols.includes("*")) {
                if (parentAlias === rootAlias) {
                    selectExprs.push(`${parentAlias}.*`);
                } else {
                    selectExprs.push(`row_to_json(${parentAlias}) AS ${quoteIdent(`__all_${parentAlias}`)}`);
                }
            } else {
                for (const col of cols) {
                    const expr = `${parentAlias}.${quoteIdent(col)}`;
                    selectExprs.push(parentAlias === rootAlias ? expr : `${expr} AS ${quoteIdent(`__${parentAlias}__${col}`)}`);
                }
            }

            if (parentAlias !== rootAlias) {
                const pkCol = TABLE_SCHEMA[parentTable].pk;
                selectExprs.push(`${parentAlias}.${quoteIdent(pkCol)} AS ${quoteIdent(`__pk_${parentAlias}`)}`);
            }

            for (const rel of nodeSpec.relations) {
                const parentSchema = assertKnownTable(parentTable);
                const fkInfo = parentSchema.fks[rel.relName];
                if (!fkInfo) {
                    throw new Error(`Unknown relation "${rel.relName}" on table "${parentTable}"`);
                }
                aliasCounter += 1;
                const relAlias = `t${aliasCounter}`;
                const relPath = parentPath ? `${parentPath}.${rel.relName}` : rel.relName;
                const joinType = rel.inner ? "INNER JOIN" : "LEFT JOIN";
                joinClauses.push(
                    `${joinType} public.${quoteIdent(fkInfo.table)} ${relAlias} ON ${relAlias}.${quoteIdent(fkInfo.refCol)} = ${parentAlias}.${quoteIdent(fkInfo.fkCol)}`
                );
                aliasByPath.set(relPath, { alias: relAlias, table: fkInfo.table });

                const childBucket = {
                    relName: rel.relName,
                    alias: relAlias,
                    table: fkInfo.table,
                    columns: rel.spec.columns,
                    children: []
                };
                targetBucket.push(childBucket);
                walkNode(rel.spec, relAlias, fkInfo.table, relPath, childBucket.children);
            }
        };

        walkNode(parsed, rootAlias, this.tableName, "", relationNodes);
        return { parsed, joinClauses, aliasByPath, selectExprs, relationNodes, rootAlias };
    }

    resolveColumnRef(columnExpr, foreignTable, aliasByPath) {
        if (foreignTable) {
            const target = aliasByPath.get(foreignTable);
            if (!target) throw new Error(`Unknown foreignTable "${foreignTable}" in filter`);
            return `${target.alias}.${quoteIdent(columnExpr)}`;
        }
        const dotIdx = columnExpr.lastIndexOf(".");
        if (dotIdx !== -1) {
            const relPath = columnExpr.slice(0, dotIdx);
            const col = columnExpr.slice(dotIdx + 1);
            const target = aliasByPath.get(relPath);
            if (!target) throw new Error(`Unknown relation path "${relPath}" in filter`);
            return `${target.alias}.${quoteIdent(col)}`;
        }
        return `t0.${quoteIdent(columnExpr)}`;
    }

    buildWhereClause(params, aliasByPath) {
        const clauses = [];

        for (const f of this.filters) {
            const colSql = this.resolveColumnRef(f.column, null, aliasByPath);
            if (f.type === "cmp") {
                params.push(f.value);
                clauses.push(`${colSql} ${f.op} $${params.length}`);
            } else if (f.type === "is") {
                if (f.value === null) clauses.push(`${colSql} IS NULL`);
                else if (f.value === true) clauses.push(`${colSql} IS TRUE`);
                else if (f.value === false) clauses.push(`${colSql} IS FALSE`);
                else {
                    params.push(f.value);
                    clauses.push(`${colSql} IS NOT DISTINCT FROM $${params.length}`);
                }
            } else if (f.type === "in") {
                if (!f.values.length) {
                    clauses.push("FALSE");
                } else {
                    const placeholders = f.values.map((v) => {
                        params.push(v);
                        return `$${params.length}`;
                    });
                    clauses.push(`${colSql} IN (${placeholders.join(", ")})`);
                }
            }
        }

        for (const orFilter of this.orFilters) {
            const parts = splitTopLevelCommas(orFilter.expression);
            const orPartsSql = [];
            for (const part of parts) {
                const match = part.match(/^([a-zA-Z0-9_.]+)\.(eq|neq|gt|gte|lt|lte|like|ilike|is)\.(.*)$/s);
                if (!match) throw new Error(`Unsupported .or() filter clause: ${part}`);
                const [, rawCol, op, rawVal] = match;
                const colSql = this.resolveColumnRef(rawCol, orFilter.foreignTable, aliasByPath);
                if (op === "is") {
                    if (rawVal === "null") orPartsSql.push(`${colSql} IS NULL`);
                    else if (rawVal === "true") orPartsSql.push(`${colSql} IS TRUE`);
                    else if (rawVal === "false") orPartsSql.push(`${colSql} IS FALSE`);
                } else {
                    const sqlOpMap = {
                        eq: "=", neq: "<>", gt: ">", gte: ">=",
                        lt: "<", lte: "<=", like: "LIKE", ilike: "ILIKE"
                    };
                    let val = rawVal.replace(/^"(.*)"$/s, "$1");
                    if ((op === "like" || op === "ilike") && !val.includes("%") && val.includes("*")) {
                        val = val.replace(/\*/g, "%");
                    }
                    params.push(val);
                    orPartsSql.push(`${colSql} ${sqlOpMap[op]} $${params.length}`);
                }
            }
            if (orPartsSql.length) clauses.push(`(${orPartsSql.join(" OR ")})`);
        }

        return clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
    }

    hydrateRows(rawRows, relationNodes) {
        if (!relationNodes.length) return rawRows;

        const stripInternal = (row) => {
            const out = {};
            for (const [k, v] of Object.entries(row)) {
                if (!k.startsWith("__t") && !k.startsWith("__pk_t") && !k.startsWith("__all_t")) {
                    out[k] = v;
                }
            }
            return out;
        };

        const extractNode = (rawRow, node) => {
            if (rawRow[`__pk_${node.alias}`] === null) return null;
            const allJson = rawRow[`__all_${node.alias}`];
            const obj = allJson && typeof allJson === "object" ? { ...allJson } : {};
            const prefix = `__${node.alias}__`;
            for (const col of node.columns) {
                if (col === "*") continue;
                obj[col] = rawRow[`${prefix}${col}`];
            }
            for (const child of node.children) {
                obj[child.relName] = extractNode(rawRow, child);
            }
            return obj;
        };

        return rawRows.map((rawRow) => {
            const obj = stripInternal(rawRow);
            for (const rel of relationNodes) {
                obj[rel.relName] = extractNode(rawRow, rel);
            }
            return obj;
        });
    }

    applySingleExpectation(rows) {
        if (!this.expectSingle) return { data: rows, error: null };
        if (this.expectSingle === "single") {
            if (rows.length !== 1) {
                return {
                    data: null,
                    error: {
                        code: "PGRST116",
                        message: "JSON object requested, multiple (or no) rows returned"
                    }
                };
            }
            return { data: rows[0], error: null };
        }
        if (rows.length > 1) {
            return {
                data: null,
                error: {
                    code: "PGRST116",
                    message: "JSON object requested, multiple (or no) rows returned"
                }
            };
        }
        return { data: rows[0] ?? null, error: null };
    }

    async executeSelect(executor = this.pool, sequential = false) {
        const { joinClauses, aliasByPath, selectExprs, relationNodes } = this.buildSelectTreeAndJoins();
        const params = [];
        const fromSql = `FROM public.${quoteIdent(this.tableName)} t0${joinClauses.length ? " " + joinClauses.join(" ") : ""}`;
        const whereSql = this.buildWhereClause(params, aliasByPath);

        if (this.selectOpts?.head) {
            const countRes = await executor.query(`SELECT count(*)::int AS cnt ${fromSql}${whereSql}`, params);
            return { data: null, error: null, count: countRes.rows[0]?.cnt ?? 0 };
        }

        let orderSql = "";
        if (this.orders.length) {
            const orderTerms = this.orders.map((o) => `${this.resolveColumnRef(o.column, null, aliasByPath)} ${o.ascending ? "ASC" : "DESC"}`);
            orderSql = ` ORDER BY ${orderTerms.join(", ")}`;
        }

        let limitOffsetSql = "";
        const queryParams = [...params];
        if (this.rangeStart !== null && this.rangeEnd !== null) {
            const take = Math.max(0, this.rangeEnd - this.rangeStart + 1);
            queryParams.push(take, Math.max(0, this.rangeStart));
            limitOffsetSql = ` LIMIT $${queryParams.length - 1} OFFSET $${queryParams.length}`;
        } else if (this.limitCount !== null && Number.isFinite(this.limitCount)) {
            queryParams.push(this.limitCount);
            limitOffsetSql = ` LIMIT $${queryParams.length}`;
        }

        const dataSql = `SELECT ${selectExprs.join(", ")} ${fromSql}${whereSql}${orderSql}${limitOffsetSql}`;

        if (this.selectOpts?.count === "exact") {
            const countSql = `SELECT count(*)::int AS cnt ${fromSql}${whereSql}`;
            let dataRes;
            let countRes;
            if (sequential) {
                dataRes = await executor.query(dataSql, queryParams);
                countRes = await executor.query(countSql, params);
            } else {
                [dataRes, countRes] = await Promise.all([
                    executor.query(dataSql, queryParams),
                    executor.query(countSql, params)
                ]);
            }
            const rows = this.hydrateRows(dataRes.rows, relationNodes);
            return { ...this.applySingleExpectation(rows), count: countRes.rows[0]?.cnt ?? 0 };
        }

        const dataRes = await executor.query(dataSql, queryParams);
        const rows = this.hydrateRows(dataRes.rows, relationNodes);
        return this.applySingleExpectation(rows);
    }

    buildReturningSql() {
        if (!this.wantsReturnSelect) return "";
        const parsed = parseSelectFields(this.selectStr);
        if (parsed.columns.includes("*")) return " RETURNING *";
        return ` RETURNING ${parsed.columns.map(quoteIdent).join(", ")}`;
    }

    async executeInsertOrUpsert(executor = this.pool) {
        const list = Array.isArray(this.payload) ? this.payload : [this.payload];
        if (!list.length) return { data: this.wantsReturnSelect ? [] : null, error: null };

        const validCols = await getTableColumns(executor, this.tableName);
        const colSet = new Set();
        for (const item of list) {
            for (const [k, v] of Object.entries(item || {})) {
                if (v !== undefined) {
                    if (!validCols || validCols.has(k)) {
                        colSet.add(k);
                    }
                }
            }
        }
        const cols = [...colSet];
        const params = [];
        const tupleSql = list.map((row) => {
            const cells = cols.map((col) => {
                const rawVal = row[col];
                if (rawVal === undefined) return "DEFAULT";
                params.push(normalizeParamValue(this.tableName, col, rawVal));
                return `$${params.length}`;
            });
            return `(${cells.join(", ")})`;
        });

        let conflictSql = "";
        if (this.op === "upsert") {
            const conflictCols = String(this.upsertOpts?.onConflict || this.tableSchema.pk)
                .split(",")
                .map((c) => c.trim())
                .filter(Boolean);
            const conflictSet = new Set(conflictCols);
            const updateCols = cols.filter((c) => !conflictSet.has(c));
            const assignmentCols = this.upsertOpts?.ignoreDuplicates || !updateCols.length ? conflictCols : updateCols;
            conflictSql = ` ON CONFLICT (${conflictCols.map(quoteIdent).join(", ")}) DO UPDATE SET ${assignmentCols.map((c) => `${quoteIdent(c)} = EXCLUDED.${quoteIdent(c)}`).join(", ")}`;
        }

        const sql = `INSERT INTO public.${quoteIdent(this.tableName)} (${cols.map(quoteIdent).join(", ")}) VALUES ${tupleSql.join(", ")}${conflictSql}${this.buildReturningSql()}`;
        const res = await executor.query(sql, params);
        if (!this.wantsReturnSelect) return { data: null, error: null };
        return this.applySingleExpectation(res.rows);
    }

    async executeUpdate(executor = this.pool) {
        const validCols = await getTableColumns(executor, this.tableName);
        const entries = Object.entries(this.payload || {}).filter(
            ([col, v]) => v !== undefined && (!validCols || validCols.has(col))
        );
        const params = [];
        const setSql = entries.map(([col, val]) => {
            params.push(normalizeParamValue(this.tableName, col, val));
            return `${quoteIdent(col)} = $${params.length}`;
        });
        const aliasByPath = new Map([["", { alias: "t0", table: this.tableName }]]);
        const whereSql = this.buildWhereClause(params, aliasByPath);
        const sql = `UPDATE public.${quoteIdent(this.tableName)} AS t0 SET ${setSql.join(", ")}${whereSql}${this.buildReturningSql()}`;
        const res = await executor.query(sql, params);
        if (!this.wantsReturnSelect) return { data: null, error: null };
        return this.applySingleExpectation(res.rows);
    }

    async executeDelete(executor = this.pool) {
        const params = [];
        const aliasByPath = new Map([["", { alias: "t0", table: this.tableName }]]);
        const whereSql = this.buildWhereClause(params, aliasByPath);
        const sql = `DELETE FROM public.${quoteIdent(this.tableName)} AS t0${whereSql}${this.buildReturningSql()}`;
        const res = await executor.query(sql, params);
        if (!this.wantsReturnSelect) return { data: null, error: null };
        return this.applySingleExpectation(res.rows);
    }

    async runOperationOnExecutor(executor, sequential = false) {
        if (this.initError) throw this.initError;
        if (this.op === "select") return await this.executeSelect(executor, sequential);
        if (this.op === "insert" || this.op === "upsert") return await this.executeInsertOrUpsert(executor);
        if (this.op === "update") return await this.executeUpdate(executor);
        if (this.op === "delete") return await this.executeDelete(executor);
        throw new Error(`Unsupported operation: ${this.op}`);
    }

    async execute() {
        try {
            if (this.initError) throw this.initError;
            const activeActor = this.actorContext || getDbActor();
            if (activeActor && !this.isTransactionClient && typeof this.pool.connect === "function") {
                const conn = await this.pool.connect();
                try {
                    await conn.query("BEGIN");
                    await applyDbActorLocals(conn, activeActor);
                    const result = await this.runOperationOnExecutor(conn, true);
                    await conn.query("COMMIT");
                    return result;
                } catch (err) {
                    await conn.query("ROLLBACK").catch(() => {});
                    throw err;
                } finally {
                    await clearDbActorLocals(conn).catch(() => {});
                    conn.release();
                }
            }
            return await this.runOperationOnExecutor(this.pool, this.isTransactionClient);
        } catch (err) {
            return { data: null, error: formatPgError(err), count: null };
        }
    }
}

function createRdsExamRepository(options = {}) {
    const pool = options.pool || getRdsPool();
    const fixedActor = options.actorContext || null;
    const supabaseServices = options.supabaseServices || createSupabaseServiceRepository({
        storageClient: options.storageClient
    });

    function buildClientHandle(executor, isTransactionClient = false, actorOverride = fixedActor) {
        return {
            driver: "rds",
            pool,
            storage: supabaseServices.storage,
            from(tableName) {
                return new RdsQueryBuilder(executor, tableName, {
                    isTransactionClient,
                    actorContext: actorOverride
                });
            },
            async rpc(fnName, args = {}) {
                const activeActor = actorOverride || getDbActor();
                const runRpc = async (targetExec) => {
                    const safeFn = quoteIdent(fnName);
                    const entries = Object.entries(args || {}).filter(([, v]) => v !== undefined);
                    const params = [];
                    const namedArgsSql = entries.map(([paramName, val]) => {
                        quoteIdent(paramName);
                        params.push(val);
                        return `${paramName} => $${params.length}`;
                    });

                    if (SET_RETURNING_RPCS.has(fnName)) {
                        const sql = `SELECT * FROM public.${safeFn}(${namedArgsSql.join(", ")})`;
                        const res = await targetExec.query(sql, params);
                        return { data: res.rows, error: null };
                    }

                    const sql = `SELECT public.${safeFn}(${namedArgsSql.join(", ")}) AS result`;
                    const res = await targetExec.query(sql, params);
                    return { data: res.rows[0]?.result ?? null, error: null };
                };

                try {
                    if (activeActor && !isTransactionClient && typeof executor.connect === "function") {
                        const conn = await executor.connect();
                        try {
                            await conn.query("BEGIN");
                            await applyDbActorLocals(conn, activeActor);
                            const out = await runRpc(conn);
                            await conn.query("COMMIT");
                            return out;
                        } catch (err) {
                            await conn.query("ROLLBACK").catch(() => {});
                            throw err;
                        } finally {
                            await clearDbActorLocals(conn).catch(() => {});
                            conn.release();
                        }
                    }
                    return await runRpc(executor);
                } catch (err) {
                    return { data: null, error: formatPgError(err) };
                }
            }
        };
    }

    const rootHandle = buildClientHandle(pool, false, fixedActor);
    return {
        ...rootHandle,
        async healthCheck() {
            return await checkRdsHealth(pool);
        },
        async withTransaction(fn, txOptions = {}) {
            const activeActor = txOptions.actorContext || fixedActor || getDbActor();
            const conn = await pool.connect();
            try {
                await conn.query("BEGIN");
                if (activeActor) {
                    await applyDbActorLocals(conn, activeActor);
                }
                const txRepo = buildClientHandle(conn, true, activeActor);
                const result = await fn(txRepo);
                await conn.query("COMMIT");
                return result;
            } catch (err) {
                try {
                    await conn.query("ROLLBACK");
                } catch {
                    // Best-effort rollback on connection failure
                }
                throw err;
            } finally {
                if (activeActor) {
                    await clearDbActorLocals(conn).catch(() => {});
                }
                conn.release();
            }
        }
    };
}

module.exports = {
    createRdsExamRepository,
    TABLE_SCHEMA
};

