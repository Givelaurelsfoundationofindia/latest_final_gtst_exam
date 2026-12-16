/**
 * DualDatabaseService — Unified Multi-Database Read Aggregator & Router
 *
 * Automatically queries BOTH AWS RDS PostgreSQL and Exam Supabase concurrently,
 * unifies and deduplicates records across both sources, and guarantees that:
 * 1. Student Status (exam_sessions)
 * 2. Violations (exam_events, proctoring_alerts)
 * 3. Student Data (exam_candidates)
 * 4. Live Students (student_presence, live_proctoring_sessions)
 * 5. Captured Images (system_check_screenshots)
 * 6. Results (exam_sessions scores, rankings, answers)
 * are ALWAYS fully visible in the admin portal regardless of which database
 * the student or application connected to.
 */

const { getExamSupabaseServiceClient } = require("../config/supabase");
const { createRdsExamRepository } = require("./rdsExamRepository");

function getTableDedupeKey(tableName) {
    switch (tableName) {
        case "exam_candidates":
            return (row) => row.registration_id || row.id;
        case "exam_sessions":
            return (row) => row.id || (row.candidate_id && row.exam_id ? `${row.candidate_id}_${row.exam_id}` : null);
        case "student_presence":
        case "student_login_sessions":
            return (row) => row.candidate_id || row.id;
        case "system_check_screenshots":
            return (row) => row.id || row.storage_path || (row.candidate_id && row.exam_id ? `${row.candidate_id}_${row.exam_id}` : null);
        case "exam_events":
            return (row) => row.id || row.client_event_id;
        case "live_proctoring_sessions":
            return (row) => row.id || (row.candidate_id && row.exam_id ? `${row.candidate_id}_${row.exam_id}` : null);
        case "exams":
            return (row) => row.id || row.exam_code;
        case "classes":
            return (row) => row.id || (row.exam_id && row.class_name ? `${row.exam_id}_${row.class_name}` : null);
        case "subjects":
            return (row) => row.id || (row.class_id && row.subject_name ? `${row.class_id}_${row.subject_name}` : null);
        case "questions":
            return (row) => row.id;
        case "exam_answers":
            return (row) => row.id || (row.session_id && row.question_id ? `${row.session_id}_${row.question_id}` : null);
        default:
            return (row) => row.id;
    }
}

function mergeRowPair(tableName, existing, incoming) {
    if (!existing) return incoming;
    if (!incoming) return existing;

    // For exam_sessions, prefer SUBMITTED over IN_PROGRESS, and prefer records with actual scores
    if (tableName === "exam_sessions") {
        if (incoming.status === "SUBMITTED" && existing.status !== "SUBMITTED") {
            return { ...existing, ...incoming };
        }
        if (existing.status === "SUBMITTED" && incoming.status !== "SUBMITTED") {
            return { ...incoming, ...existing };
        }
    }

    // Determine which row is newer based on timestamps
    const timeA = new Date(existing.updated_at || existing.last_activity_at || existing.created_at || 0).getTime();
    const timeB = new Date(incoming.updated_at || incoming.last_activity_at || incoming.created_at || 0).getTime();

    const newer = timeB >= timeA ? incoming : existing;
    const older = timeB >= timeA ? existing : incoming;

    // Merge: newer overwrites older, but fill in any null/undefined fields from the older record
    const merged = { ...older, ...newer };
    for (const [key, val] of Object.entries(older)) {
        if (merged[key] === null || merged[key] === undefined) {
            merged[key] = val;
        }
    }
    return merged;
}

class DualQueryBuilder {
    constructor(tableName, getPrimaryClient, getSecondaryClient) {
        this.tableName = tableName;
        this.getPrimary = getPrimaryClient;
        this.getSecondary = getSecondaryClient;
        this.op = "select";
        this.selectArgs = ["*"];
        this.selectCalled = false;
        this.filters = [];
        this.orderings = [];
        this.rangeStart = null;
        this.rangeEnd = null;
        this.limitCount = null;
        this.singleMode = null; // 'single' | 'maybeSingle' | null
        this.isHeadOnly = false;
        this.countType = null;
        this.mutationType = null;
        this.mutationPayload = null;
        this.mutationOptions = null;
    }

    select(columns = "*", options = {}) {
        this.selectCalled = true;
        this.selectArgs = [columns, options];
        if (options && options.head === true) {
            this.isHeadOnly = true;
        }
        if (options && options.count) {
            this.countType = options.count;
        }
        return this;
    }

    insert(data, options = {}) {
        this.op = "mutation";
        this.mutationType = "insert";
        this.mutationPayload = data;
        this.mutationOptions = options;
        return this;
    }

    update(data, options = {}) {
        this.op = "mutation";
        this.mutationType = "update";
        this.mutationPayload = data;
        this.mutationOptions = options;
        return this;
    }

    delete(options = {}) {
        this.op = "mutation";
        this.mutationType = "delete";
        this.mutationOptions = options;
        return this;
    }

    upsert(data, options = {}) {
        this.op = "mutation";
        this.mutationType = "upsert";
        this.mutationPayload = data;
        this.mutationOptions = options;
        return this;
    }

    eq(column, value) {
        this.filters.push({ type: "eq", column, value });
        return this;
    }

    neq(column, value) {
        this.filters.push({ type: "neq", column, value });
        return this;
    }

    gt(column, value) {
        this.filters.push({ type: "gt", column, value });
        return this;
    }

    gte(column, value) {
        this.filters.push({ type: "gte", column, value });
        return this;
    }

    lt(column, value) {
        this.filters.push({ type: "lt", column, value });
        return this;
    }

    lte(column, value) {
        this.filters.push({ type: "lte", column, value });
        return this;
    }

    like(column, pattern) {
        this.filters.push({ type: "like", column, pattern });
        return this;
    }

    ilike(column, pattern) {
        this.filters.push({ type: "ilike", column, pattern });
        return this;
    }

    is(column, value) {
        this.filters.push({ type: "is", column, value });
        return this;
    }

    in(column, values) {
        this.filters.push({ type: "in", column, values });
        return this;
    }

    or(filterStr) {
        this.filters.push({ type: "or", filterStr });
        return this;
    }

    not(column, operator, value) {
        this.filters.push({ type: "not", column, operator, value });
        return this;
    }

    order(column, options = {}) {
        this.orderings.push({ column, ascending: options.ascending !== false });
        return this;
    }

    range(start, end) {
        this.rangeStart = start;
        this.rangeEnd = end;
        return this;
    }

    limit(count) {
        this.limitCount = count;
        return this;
    }

    single() {
        this.singleMode = "single";
        return this;
    }

    maybeSingle() {
        this.singleMode = "maybeSingle";
        return this;
    }

    _applyFilters(builder) {
        let q = builder;
        for (const f of this.filters) {
            if (f.type === "eq") q = q.eq(f.column, f.value);
            else if (f.type === "neq") q = q.neq(f.column, f.value);
            else if (f.type === "gt") q = q.gt(f.column, f.value);
            else if (f.type === "gte") q = q.gte(f.column, f.value);
            else if (f.type === "lt") q = q.lt(f.column, f.value);
            else if (f.type === "lte") q = q.lte(f.column, f.value);
            else if (f.type === "like") q = q.like(f.column, f.pattern);
            else if (f.type === "ilike") q = q.ilike(f.column, f.pattern);
            else if (f.type === "is") q = q.is(f.column, f.value);
            else if (f.type === "in") q = q.in(f.column, f.values);
            else if (f.type === "or") q = q.or(f.filterStr);
            else if (f.type === "not" && typeof q.not === "function") q = q.not(f.column, f.operator, f.value);
        }

        for (const o of this.orderings) {
            q = q.order(o.column, { ascending: o.ascending });
        }
        return q;
    }

    async execute() {
        // Mutations are strictly routed to the primary client to preserve single-writer fencing
        if (this.op === "mutation") {
            const primary = this.getPrimary();
            if (!primary) {
                return { data: null, error: { message: "No active primary database client available" } };
            }
            let b = primary.from(this.tableName);
            if (this.mutationType === "insert") b = b.insert(this.mutationPayload, this.mutationOptions);
            else if (this.mutationType === "update") b = b.update(this.mutationPayload, this.mutationOptions);
            else if (this.mutationType === "delete") b = b.delete(this.mutationOptions);
            else if (this.mutationType === "upsert") b = b.upsert(this.mutationPayload, this.mutationOptions);
            b = this._applyFilters(b);

            if (this.selectCalled && typeof b.select === "function") {
                b = b.select(...(this.selectArgs || ["*"]));
            }

            if (this.singleMode === "single" && typeof b.single === "function") {
                b = b.single();
            } else if (this.singleMode === "maybeSingle" && typeof b.maybeSingle === "function") {
                b = b.maybeSingle();
            }

            const res = await b;
            if (!res) return { data: null, error: null };

            // Normalize and enforce single/maybeSingle/array semantics
            if (this.singleMode === "single") {
                if (Array.isArray(res.data)) {
                    if (res.data.length === 0) {
                        return {
                            ...res,
                            data: null,
                            error: res.error || {
                                message: "JSON object requested, multiple (or no) rows returned",
                                code: "PGRST116"
                            }
                        };
                    }
                    return { ...res, data: res.data[0] };
                }
            } else if (this.singleMode === "maybeSingle") {
                if (Array.isArray(res.data)) {
                    return {
                        ...res,
                        data: res.data.length > 0 ? res.data[0] : null
                    };
                }
            }

            return res;
        }

        // For SELECT queries: execute on BOTH RDS and Supabase in parallel
        const primary = this.getPrimary();
        const secondary = this.getSecondary();

        let primaryBuilder = null;
        let secondaryBuilder = null;

        try {
            primaryBuilder = primary ? primary.from(this.tableName).select(...this.selectArgs) : null;
            if (primaryBuilder) primaryBuilder = this._applyFilters(primaryBuilder);
        } catch {
            primaryBuilder = null;
        }

        try {
            secondaryBuilder = secondary ? secondary.from(this.tableName).select(...this.selectArgs) : null;
            if (secondaryBuilder) secondaryBuilder = this._applyFilters(secondaryBuilder);
        } catch {
            secondaryBuilder = null;
        }

        const promises = [];
        if (primaryBuilder) {
            promises.push(
                Promise.resolve(primaryBuilder)
                    .then((res) => ({ src: "primary", ...res }))
                    .catch((err) => ({ src: "primary", data: null, error: err }))
            );
        }
        if (secondaryBuilder) {
            promises.push(
                Promise.resolve(secondaryBuilder)
                    .then((res) => ({ src: "secondary", ...res }))
                    .catch((err) => ({ src: "secondary", data: null, error: err }))
            );
        }

        const settled = await Promise.all(promises);

        const primaryResult = settled.find((r) => r.src === "primary") || null;
        const secondaryResult = settled.find((r) => r.src === "secondary") || null;

        // If head-only count query
        if (this.isHeadOnly) {
            const countA = primaryResult?.count ?? 0;
            const countB = secondaryResult?.count ?? 0;
            return {
                data: null,
                count: Math.max(countA, countB),
                error: primaryResult?.error && secondaryResult?.error ? primaryResult.error : null
            };
        }

        const rowsA = Array.isArray(primaryResult?.data) ? primaryResult.data : primaryResult?.data ? [primaryResult.data] : [];
        const rowsB = Array.isArray(secondaryResult?.data) ? secondaryResult.data : secondaryResult?.data ? [secondaryResult.data] : [];

        // Merge and deduplicate records
        const dedupeFn = getTableDedupeKey(this.tableName);
        const mergedMap = new Map();

        const resolveKey = (row) => {
            if (!row || typeof row !== "object") return null;
            const customKey = dedupeFn ? dedupeFn(row) : null;
            if (customKey !== undefined && customKey !== null && customKey !== "") {
                return String(customKey);
            }
            if (row.id) return String(row.id);
            if (row.registration_id) return String(row.registration_id);
            if (row.storage_path) return String(row.storage_path);
            if (row.client_event_id) return String(row.client_event_id);
            if (row.candidate_id && row.exam_id) return `${row.candidate_id}_${row.exam_id}`;
            if (row.session_id && row.question_id) return `${row.session_id}_${row.question_id}`;
            if (this.singleMode) return "_single_row";
            return `_row_${JSON.stringify(row)}`;
        };

        // Populate from secondary (Supabase) first
        for (const row of rowsB) {
            if (!row) continue;
            const key = resolveKey(row);
            if (key) mergedMap.set(String(key), row);
        }

        // Merge primary (RDS), updating or inserting
        for (const row of rowsA) {
            if (!row) continue;
            const key = resolveKey(row);
            if (key) {
                const sKey = String(key);
                if (mergedMap.has(sKey)) {
                    mergedMap.set(sKey, mergeRowPair(this.tableName, mergedMap.get(sKey), row));
                } else {
                    mergedMap.set(sKey, row);
                }
            }
        }

        let combined = Array.from(mergedMap.values());

        // Apply in-memory sort if orderings were requested
        if (this.orderings.length > 0) {
            combined.sort((a, b) => {
                for (const o of this.orderings) {
                    const valA = a[o.column];
                    const valB = b[o.column];
                    if (valA === valB) continue;
                    if (valA === null || valA === undefined) return 1;
                    if (valB === null || valB === undefined) return -1;
                    const cmp = valA > valB ? 1 : -1;
                    return o.ascending ? cmp : -cmp;
                }
                return 0;
            });
        }

        const totalCount = combined.length;

        // Apply in-memory pagination if range was requested
        let pagedRows = combined;
        if (this.rangeStart !== null && this.rangeEnd !== null) {
            pagedRows = combined.slice(this.rangeStart, this.rangeEnd + 1);
        } else if (this.limitCount !== null) {
            pagedRows = combined.slice(0, this.limitCount);
        }

        if (this.singleMode === "single") {
            const row = pagedRows[0] || null;
            if (!row) {
                return {
                    data: null,
                    error: { message: "JSON object requested, multiple (or no) rows returned", code: "PGRST116" }
                };
            }
            return { data: row, error: null };
        }

        if (this.singleMode === "maybeSingle") {
            return { data: pagedRows[0] || null, error: null };
        }

        return {
            data: pagedRows,
            count: this.countType ? totalCount : undefined,
            error: null
        };
    }

    then(onFulfilled, onRejected) {
        return this.execute().then(onFulfilled, onRejected);
    }

    catch(onRejected) {
        return this.execute().catch(onRejected);
    }
}

class DualDatabaseClient {
    constructor() {
        this.primary = null;
        this.secondary = null;
        this.getPrimaryClient = this.getPrimaryClient.bind(this);
        this.getSecondaryClient = this.getSecondaryClient.bind(this);
        this.from = this.from.bind(this);
        this.rpc = this.rpc.bind(this);
    }

    getPrimaryClient() {
        if (this.primary) return this.primary;
        try {
            const { getFailoverManager } = require("./DatabaseFailoverManager");
            this.primary = getFailoverManager().getActiveClient();
        } catch {
            this.primary = createRdsExamRepository();
        }
        return this.primary;
    }

    getSecondaryClient() {
        if (!this.secondary) {
            this.secondary = getExamSupabaseServiceClient();
        }
        return this.secondary;
    }

    from(tableName) {
        return new DualQueryBuilder(
            tableName,
            this.getPrimaryClient,
            this.getSecondaryClient
        );
    }

    get storage() {
        // Storage is unified on Supabase Storage
        const sec = this.getSecondaryClient();
        return sec.storage;
    }

    async rpc(fnName, args) {
        try {
            const primary = this.getPrimaryClient();
            if (primary && typeof primary.rpc === "function") {
                const res = await primary.rpc(fnName, args);
                if (!res?.error) return res;
            }
        } catch (err) {
            console.warn(`[DualDatabaseClient.rpc] primary error on ${fnName}:`, err.message);
        }
        try {
            const secondary = this.getSecondaryClient();
            if (secondary && typeof secondary.rpc === "function") {
                return await secondary.rpc(fnName, args);
            }
        } catch (err) {
            console.warn(`[DualDatabaseClient.rpc] secondary error on ${fnName}:`, err.message);
        }
        return { data: null, error: new Error(`RPC ${fnName} failed on both drivers`) };
    }
}

let dualInstance = null;
function getDualDatabaseClient() {
    if (!dualInstance) {
        dualInstance = new DualDatabaseClient();
    }
    return dualInstance;
}

module.exports = {
    DualQueryBuilder,
    DualDatabaseClient,
    getDualDatabaseClient
};
