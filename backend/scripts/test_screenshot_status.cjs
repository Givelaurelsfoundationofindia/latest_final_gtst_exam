const dotenv = require("dotenv");
dotenv.config({ path: "/srv/gtst/app/backend/.env" });
const { Pool } = require("pg");
const { getExamSupabaseServiceClient } = require("../src/config/supabase");

async function checkScreenshots() {
    const rdsPool = new Pool({
        host: process.env.RDS_HOST,
        port: process.env.RDS_PORT || 5432,
        database: process.env.RDS_DATABASE,
        user: process.env.RDS_USER,
        password: process.env.RDS_PASSWORD,
        ssl: { rejectUnauthorized: false }
    });

    const sb = getExamSupabaseServiceClient();

    console.log("=== 1. Checking Supabase Storage Bucket ===");
    try {
        const { data: bucketList, error: bucketError } = await sb.storage.from("system-check-screenshots").list("", { limit: 10 });
        if (bucketError) console.error("Bucket list error:", bucketError);
        else console.log("Bucket list top items:", bucketList);
    } catch (err) {
        console.error("Storage exception:", err.message);
    }

    console.log("\n=== 2. Checking Recent system_check_screenshots Rows in RDS ===");
    const rdsRows = await rdsPool.query(`
        SELECT id, candidate_id, exam_id, registration_id, captured_at, storage_path 
        FROM system_check_screenshots 
        ORDER BY captured_at DESC NULLS LAST, id DESC 
        LIMIT 5;
    `);
    console.log("RDS recent screenshots:", rdsRows.rows);

    console.log("\n=== 3. Checking Recent system_check_screenshots Rows in Supabase ===");
    const { data: sbRows, error: sbError } = await sb
        .from("system_check_screenshots")
        .select("id, candidate_id, exam_id, registration_id, captured_at, storage_path")
        .order("captured_at", { ascending: false })
        .limit(5);
    if (sbError) console.error("Supabase error:", sbError);
    else console.log("Supabase recent screenshots:", sbRows);

    console.log("\n=== 4. Checking Recent Candidates in RDS ===");
    const rdsCand = await rdsPool.query(`
        SELECT id, registration_id, full_name, last_verified_at, created_at 
        FROM exam_candidates 
        ORDER BY last_verified_at DESC NULLS LAST 
        LIMIT 5;
    `);
    console.log("Recent candidates in RDS:", rdsCand.rows);

    await rdsPool.end();
}

checkScreenshots().catch(console.error);

