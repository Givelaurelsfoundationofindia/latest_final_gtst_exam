/**
 * GTST+ Phase 2 — Comprehensive Read-Only Database Reconciliation Auditor
 * 
 * STRICTLY READ-ONLY: Executes ONLY SELECT queries against AWS RDS and Exam Supabase.
 * Zero modifications, zero schema changes, zero mutations.
 */

const dotenv = require("dotenv");
dotenv.config({ path: "/srv/gtst/app/backend/.env" });
const { Pool } = require("pg");
const { createClient } = require("@supabase/supabase-js");
const fs = require("fs");

async function runAudit() {
    console.log("=================================================================");
    console.log("PHASE 2: READ-ONLY DATABASE RECONCILIATION AUDIT");
    console.log("=================================================================\n");

    const rdsPool = new Pool({
        host: process.env.RDS_HOST,
        port: process.env.RDS_PORT || 5432,
        database: process.env.RDS_DATABASE,
        user: process.env.RDS_USER,
        password: process.env.RDS_PASSWORD,
        ssl: { rejectUnauthorized: false }
    });

    const sbClient = createClient(
        process.env.EXAM_SUPABASE_URL,
        process.env.EXAM_SUPABASE_SERVICE_ROLE_KEY
    );

    const auditData = {
        timestamp: new Date().toISOString(),
        schema: {},
        counts: {},
        recordComparisons: {},
        questionBankDiscrepancy: {},
        specialColumns: {}
    };

    // -------------------------------------------------------------------------
    // STEP 1: SCHEMA AUDIT
    // -------------------------------------------------------------------------
    console.log("--- 1. Querying RDS Schema Metadata ---");

    // Tables
    const rdsTablesRes = await rdsPool.query(`
        SELECT table_name 
        FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
        ORDER BY table_name;
    `);
    const rdsTables = rdsTablesRes.rows.map(r => r.table_name);
    console.log(`Found ${rdsTables.length} tables in RDS: ${rdsTables.join(", ")}`);

    // Columns
    const rdsColsRes = await rdsPool.query(`
        SELECT table_name, column_name, data_type, is_nullable, column_default
        FROM information_schema.columns
        WHERE table_schema = 'public'
        ORDER BY table_name, ordinal_position;
    `);
    const rdsColumnsByTable = {};
    for (const row of rdsColsRes.rows) {
        if (!rdsColumnsByTable[row.table_name]) rdsColumnsByTable[row.table_name] = [];
        rdsColumnsByTable[row.table_name].push(row);
    }

    // Constraints (PK, FK, Unique, Check)
    const rdsConstraintsRes = await rdsPool.query(`
        SELECT 
            conrelid::regclass::text AS table_name,
            conname AS constraint_name,
            contype AS constraint_type,
            pg_get_constraintdef(oid) AS definition
        FROM pg_constraint
        WHERE connamespace = 'public'::regnamespace
        ORDER BY conrelid::regclass::text, conname;
    `);

    // Indexes
    const rdsIndexesRes = await rdsPool.query(`
        SELECT tablename, indexname, indexdef
        FROM pg_indexes
        WHERE schemaname = 'public'
        ORDER BY tablename, indexname;
    `);

    // Triggers
    const rdsTriggersRes = await rdsPool.query(`
        SELECT event_object_table AS table_name, trigger_name, event_manipulation, action_statement
        FROM information_schema.triggers
        WHERE trigger_schema = 'public'
        ORDER BY event_object_table, trigger_name;
    `);

    // Functions / Stored Procedures / RPCs
    const rdsFuncsRes = await rdsPool.query(`
        SELECT 
            p.proname AS function_name,
            pg_get_function_arguments(p.oid) AS argument_types,
            t.typname AS return_type
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_type t ON t.oid = p.prorettype
        WHERE n.nspname = 'public'
        ORDER BY p.proname;
    `);

    // RLS Policies
    const rdsPoliciesRes = await rdsPool.query(`
        SELECT 
            polrelid::regclass::text AS table_name,
            polname AS policy_name,
            polcmd AS command,
            pg_get_expr(polqual, polrelid) AS using_expression,
            pg_get_expr(polwithcheck, polrelid) AS with_check
        FROM pg_policy
        ORDER BY polrelid::regclass::text, polname;
    `);

    // Check Supabase Schema via API inspection for all known tables
    console.log("--- 2. Inspecting Supabase Tables via Service API ---");
    const sbTableAudit = {};
    for (const table of rdsTables) {
        try {
            const { data, count, error } = await sbClient
                .from(table)
                .select("*", { count: "exact", head: false })
                .limit(1);

            if (error) {
                sbTableAudit[table] = { exists: false, error: error.message };
            } else {
                const sampleRow = data && data[0] ? data[0] : null;
                sbTableAudit[table] = {
                    exists: true,
                    count: count,
                    sampleColumns: sampleRow ? Object.keys(sampleRow) : "empty_table"
                };
            }
        } catch (err) {
            sbTableAudit[table] = { exists: false, error: err.message };
        }
    }

    // -------------------------------------------------------------------------
    // STEP 2: SPECIAL COLUMN INSPECTION
    // -------------------------------------------------------------------------
    console.log("--- 3. Checking Special Columns ---");
    // exam_candidates.date_of_birth
    const rdsDobCol = rdsColsRes.rows.find(c => c.table_name === "exam_candidates" && (c.column_name === "date_of_birth" || c.column_name === "dob"));
    // classes.is_active
    const rdsClassIsActive = rdsColsRes.rows.find(c => c.table_name === "classes" && c.column_name === "is_active");
    // live_proctoring_sessions / events / proctoring_alerts
    const rdsLiveProcTable = rdsTables.includes("live_proctoring_sessions");
    const rdsLiveEventsTable = rdsTables.includes("live_proctoring_events");
    const rdsProcAlertsTable = rdsTables.includes("proctoring_alerts");

    // Supabase column checks for exam_candidates and classes
    const { data: sbCandSample } = await sbClient.from("exam_candidates").select("*").limit(1);
    const { data: sbClassSample } = await sbClient.from("classes").select("*").limit(1);

    auditData.specialColumns = {
        rds: {
            exam_candidates_dob: rdsDobCol || null,
            classes_is_active: rdsClassIsActive || null,
            live_proctoring_sessions_exists: rdsLiveProcTable,
            live_proctoring_events_exists: rdsLiveEventsTable,
            proctoring_alerts_exists: rdsProcAlertsTable
        },
        supabase: {
            exam_candidates_columns: sbCandSample && sbCandSample[0] ? Object.keys(sbCandSample[0]) : [],
            classes_columns: sbClassSample && sbClassSample[0] ? Object.keys(sbClassSample[0]) : [],
            live_proctoring_sessions: sbTableAudit["live_proctoring_sessions"] || null,
            live_proctoring_events: sbTableAudit["live_proctoring_events"] || null,
            proctoring_alerts: sbTableAudit["proctoring_alerts"] || null
        }
    };

    // -------------------------------------------------------------------------
    // STEP 3: RECORD-LEVEL COMPARISON FOR CORE ENTITIES
    // -------------------------------------------------------------------------
    console.log("--- 4. Performing Record-Level Comparisons ---");

    const entitiesToCompare = [
        { name: "exam_candidates", key: "id", altKey: "registration_id" },
        { name: "exams", key: "id", altKey: "exam_code" },
        { name: "classes", key: "id" },
        { name: "subjects", key: "id" },
        { name: "questions", key: "id" },
        { name: "exam_sessions", key: "id" },
        { name: "exam_answers", key: "id" },
        { name: "exam_attempt_questions", key: "id" },
        { name: "student_presence", key: "candidate_id" },
        { name: "student_login_sessions", key: "candidate_id" },
        { name: "exam_events", key: "id" },
        { name: "system_check_screenshots", key: "id" },
        { name: "live_proctoring_sessions", key: "id" },
        { name: "proctoring_alerts", key: "id" }
    ];

    for (const ent of entitiesToCompare) {
        if (!rdsTables.includes(ent.name) || !sbTableAudit[ent.name]?.exists) {
            console.log(`Skipping ${ent.name} (not present in both databases)`);
            auditData.recordComparisons[ent.name] = { status: "not_present_in_both", rdsExists: rdsTables.includes(ent.name), sbExists: sbTableAudit[ent.name]?.exists };
            continue;
        }

        try {
            // Read from RDS
            const rdsRowsRes = await rdsPool.query(`SELECT * FROM "${ent.name}"`);
            const rdsRows = rdsRowsRes.rows;

            // Read from Supabase (fetch in batches if large)
            let sbRows = [];
            let from = 0;
            const batchSize = 1000;
            while (true) {
                const { data, error } = await sbClient
                    .from(ent.name)
                    .select("*")
                    .range(from, from + batchSize - 1);
                if (error || !data || data.length === 0) break;
                sbRows.push(...data);
                if (data.length < batchSize) break;
                from += batchSize;
            }

            const rdsMap = new Map();
            for (const r of rdsRows) {
                const k = r[ent.key];
                if (k) rdsMap.set(k, r);
            }

            const sbMap = new Map();
            for (const r of sbRows) {
                const k = r[ent.key];
                if (k) sbMap.set(k, r);
            }

            let matchingCount = 0;
            let conflictingCount = 0;
            const conflicts = [];
            const rdsOnly = [];
            const sbOnly = [];

            for (const [id, rdsRow] of rdsMap.entries()) {
                if (sbMap.has(id)) {
                    matchingCount++;
                    const sbRow = sbMap.get(id);
                    // Compare updated_at or key fields
                    const rdsTime = rdsRow.updated_at ? new Date(rdsRow.updated_at).getTime() : 0;
                    const sbTime = sbRow.updated_at ? new Date(sbRow.updated_at).getTime() : 0;
                    if (rdsTime !== sbTime || (rdsRow.status && sbRow.status && rdsRow.status !== sbRow.status)) {
                        conflictingCount++;
                        if (conflicts.length < 5) {
                            conflicts.push({
                                id,
                                rdsStatus: rdsRow.status,
                                sbStatus: sbRow.status,
                                rdsUpdated: rdsRow.updated_at,
                                sbUpdated: sbRow.updated_at
                            });
                        }
                    }
                } else {
                    rdsOnly.push(id);
                }
            }

            for (const id of sbMap.keys()) {
                if (!rdsMap.has(id)) {
                    sbOnly.push(id);
                }
            }

            // Check duplicate registration_id for candidates
            let dupRegIds = [];
            if (ent.name === "exam_candidates") {
                const regMap = new Map();
                for (const r of rdsRows) {
                    if (r.registration_id) {
                        if (!regMap.has(r.registration_id)) regMap.set(r.registration_id, []);
                        regMap.get(r.registration_id).push({ db: "rds", id: r.id });
                    }
                }
                for (const r of sbRows) {
                    if (r.registration_id) {
                        if (!regMap.has(r.registration_id)) regMap.set(r.registration_id, []);
                        regMap.get(r.registration_id).push({ db: "sb", id: r.id });
                    }
                }
                for (const [regId, occurrences] of regMap.entries()) {
                    if (occurrences.length > 1) {
                        const uniqueIds = new Set(occurrences.map(o => o.id));
                        if (uniqueIds.size > 1) {
                            dupRegIds.push({ regId, occurrences });
                        }
                    }
                }
            }

            auditData.recordComparisons[ent.name] = {
                rdsCount: rdsRows.length,
                sbCount: sbRows.length,
                matchingCount,
                conflictingCount,
                rdsOnlyCount: rdsOnly.length,
                sbOnlyCount: sbOnly.length,
                conflictsSample: conflicts,
                rdsOnlySample: rdsOnly.slice(0, 10),
                sbOnlySample: sbOnly.slice(0, 10),
                dupRegIds: dupRegIds.slice(0, 10)
            };

            console.log(`[${ent.name}] RDS: ${rdsRows.length} | Supabase: ${sbRows.length} | Matching: ${matchingCount} | RDS-only: ${rdsOnly.length} | SB-only: ${sbOnly.length} | Conflicting: ${conflictingCount}`);
        } catch (err) {
            console.error(`Error comparing ${ent.name}:`, err.message);
            auditData.recordComparisons[ent.name] = { error: err.message };
        }
    }

    // -------------------------------------------------------------------------
    // STEP 4: QUESTION BANK INVESTIGATION (600 RDS vs 371 Supabase)
    // -------------------------------------------------------------------------
    console.log("--- 5. Investigating Question Bank Discrepancy ---");
    try {
        const rdsQuestionsRes = await rdsPool.query(`
            SELECT 
                q.id, q.exam_id, q.subject_id, q.question_number, q.marks, q.status, q.created_at,
                s.subject_name, c.class_name, e.exam_name, e.exam_code
            FROM questions q
            LEFT JOIN subjects s ON s.id = q.subject_id
            LEFT JOIN classes c ON c.id = s.class_id
            LEFT JOIN exams e ON e.id = q.exam_id
            ORDER BY q.created_at;
        `);
        const rdsQuestions = rdsQuestionsRes.rows;

        let sbQuestions = [];
        let from = 0;
        while (true) {
            const { data, error } = await sbClient
                .from("questions")
                .select("id, exam_id, subject_id, question_number, marks, status, created_at")
                .range(from, from + 999);
            if (error || !data || data.length === 0) break;
            sbQuestions.push(...data);
            if (data.length < 1000) break;
            from += 1000;
        }

        const sbQMap = new Map(sbQuestions.map(q => [q.id, q]));
        const rdsQMap = new Map(rdsQuestions.map(q => [q.id, q]));

        const missingInSb = rdsQuestions.filter(q => !sbQMap.has(q.id));
        const missingInRds = sbQuestions.filter(q => !rdsQMap.has(q.id));

        // Group missing by exam, class, subject
        const missingBreakdown = {};
        for (const q of missingInSb) {
            const key = `${q.exam_name || q.exam_code || "Unknown Exam"} -> ${q.class_name || "Unknown Class"} -> ${q.subject_name || "Unknown Subject"}`;
            if (!missingBreakdown[key]) {
                missingBreakdown[key] = { count: 0, statuses: {}, sampleIds: [] };
            }
            missingBreakdown[key].count++;
            const st = q.status || "UNSPECIFIED";
            missingBreakdown[key].statuses[st] = (missingBreakdown[key].statuses[st] || 0) + 1;
            if (missingBreakdown[key].sampleIds.length < 3) {
                missingBreakdown[key].sampleIds.push(q.id);
            }
        }

        auditData.questionBankDiscrepancy = {
            totalRds: rdsQuestions.length,
            totalSupabase: sbQuestions.length,
            missingInSupabaseCount: missingInSb.length,
            missingInRdsCount: missingInRds.length,
            missingBreakdown,
            missingInSbSample: missingInSb.slice(0, 10).map(q => ({
                id: q.id,
                exam: q.exam_name,
                class: q.class_name,
                subject: q.subject_name,
                questionNum: q.question_number,
                marks: q.marks,
                status: q.status,
                created: q.created_at
            }))
        };

        console.log(`RDS Questions: ${rdsQuestions.length}, Supabase Questions: ${sbQuestions.length}`);
        console.log(`Missing from Supabase: ${missingInSb.length}`);
        console.log("Missing Breakdown by Exam/Class/Subject:");
        for (const [key, info] of Object.entries(missingBreakdown)) {
            console.log(`  * ${key}: ${info.count} questions (status: ${JSON.stringify(info.statuses)})`);
        }
    } catch (err) {
        console.error("Error in question bank investigation:", err.message);
        auditData.questionBankDiscrepancy = { error: err.message };
    }

    // -------------------------------------------------------------------------
    // FINALIZE & WRITE REPORT JSON
    // -------------------------------------------------------------------------
    auditData.schema = {
        rdsTables,
        rdsColumnsCount: rdsColsRes.rows.length,
        rdsConstraintsCount: rdsConstraintsRes.rows.length,
        rdsIndexesCount: rdsIndexesRes.rows.length,
        rdsTriggersCount: rdsTriggersRes.rows.length,
        rdsFunctionsCount: rdsFuncsRes.rows.length,
        rdsPoliciesCount: rdsPoliciesRes.rows.length,
        rdsFunctions: rdsFuncsRes.rows.map(f => `${f.function_name}(${f.argument_types}) -> ${f.return_type}`),
        supabaseTables: sbTableAudit
    };

    fs.writeFileSync("/tmp/phase2_audit_results.json", JSON.stringify(auditData, null, 2));
    console.log("\n=================================================================");
    console.log("PHASE 2 AUDIT COMPLETE — Results written to /tmp/phase2_audit_results.json");
    console.log("=================================================================");

    await rdsPool.end();
}

runAudit().catch(err => {
    console.error("FATAL Audit Error:", err);
    process.exit(1);
});

