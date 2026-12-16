/**
 * Stage 3: Read-Only Supabase -> AWS RDS Delta Reconciliation Script
 * Default mode is `--dry-run`. Pass `--apply` only during approved cutover/sync.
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
    const allowDeletes = process.argv.includes("--allow-deletes");
    const { rds, supabase } = createRdsAndSupabaseClients();

    await Promise.all([supabase.connect(), rds.connect()]);
    try {
        await supabase.query("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;");
        await supabase.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;");
        const txCheck = await supabase.query("SELECT current_setting('transaction_read_only') AS ro, now() AS ts");
        if (txCheck.rows[0].ro !== "on") throw new Error("Source Supabase session is not read-only!");

        const colsByTable = await fetchPublicColumns(supabase);
        const tables = await computeTableDeltas(supabase, rds, colsByTable);
        await supabase.query("COMMIT;");

        const report = {
            mode: apply ? "APPLY_SUPABASE_TO_RDS" : "DRY_RUN",
            sourceTimestamp: txCheck.rows[0].ts,
            tables
        };

        if (apply) {
            await applyDeltas(rds, report.tables, { allowDeletes });
            for (const t of TABLE_ORDER) {
                const orderSql = TABLE_PK_COLS[t].map((c) => `"${c}"`).join(", ");
                const res = await rds.query(`SELECT * FROM public."${t}" ORDER BY ${orderSql}`);
                const sha = tableChecksum(colsByTable[t], res.rows);
                report.tables[t].targetRowsAfter = res.rows.length;
                report.tables[t].targetSha256After = sha;
                report.tables[t].checksumMatchAfter = sha === report.tables[t].sourceSha256;
            }
        }

        for (const t of TABLE_ORDER) delete report.tables[t]._delta;
        console.log(JSON.stringify(report, null, 2));
    } finally {
        await Promise.allSettled([supabase.end(), rds.end()]);
    }
}

main().catch((err) => {
    console.error("RECONCILE_FAILED:", err.message || err);
    process.exit(1);
});
