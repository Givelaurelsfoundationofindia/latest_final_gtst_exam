/**
 * Stage 10: Reverse-Reconciliation Rollback Script (AWS RDS -> Exam Supabase)
 * Default mode is `--dry-run`. Pass `--apply` during an approved rollback only.
 */

const {
    TABLE_ORDER,
    TABLE_PK_COLS,
    tableChecksum,
    fetchPublicColumns,
    createRdsAndSupabaseClients,
    computeTableDeltas,
    applyDeltas
} = require("./_reconcileCommon.cjs");

async function main() {
    const apply = process.argv.includes("--apply");
    const { rds, supabase } = createRdsAndSupabaseClients();

    await Promise.all([rds.connect(), supabase.connect()]);
    try {
        await rds.query("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;");
        await rds.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;");
        const txCheck = await rds.query("SELECT current_setting('transaction_read_only') AS ro, now() AS ts");
        if (txCheck.rows[0].ro !== "on") throw new Error("Source RDS session is not read-only!");

        const colsByTable = await fetchPublicColumns(rds);
        const tables = await computeTableDeltas(rds, supabase, colsByTable);
        await rds.query("COMMIT;");

        const report = {
            mode: apply ? "APPLY_REVERSE_RDS_TO_SUPABASE" : "DRY_RUN",
            sourceTimestamp: txCheck.rows[0].ts,
            tables
        };

        if (apply) {
            await applyDeltas(supabase, report.tables, { allowDeletes: false });
            for (const t of TABLE_ORDER) {
                const orderSql = TABLE_PK_COLS[t].map((c) => `"${c}"`).join(", ");
                const res = await supabase.query(`SELECT * FROM public."${t}" ORDER BY ${orderSql}`);
                const sha = tableChecksum(colsByTable[t], res.rows);
                report.tables[t].targetRowsAfter = res.rows.length;
                report.tables[t].targetSha256After = sha;
                report.tables[t].checksumMatchAfter = sha === report.tables[t].sourceSha256;
            }
        }

        for (const t of TABLE_ORDER) delete report.tables[t]._delta;
        console.log(JSON.stringify(report, null, 2));
    } finally {
        await Promise.allSettled([rds.end(), supabase.end()]);
    }
}

main().catch((err) => {
    console.error("REVERSE_RECONCILE_FAILED:", err.message || err);
    process.exit(1);
});
