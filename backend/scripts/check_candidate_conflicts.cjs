const dotenv = require("dotenv");
dotenv.config({ path: "/srv/gtst/app/backend/.env" });
const { Pool } = require("pg");
const { createClient } = require("@supabase/supabase-js");

async function checkCandidateConflicts() {
    const rdsPool = new Pool({
        host: process.env.RDS_HOST,
        port: process.env.RDS_PORT || 5432,
        database: process.env.RDS_DATABASE,
        user: process.env.RDS_USER,
        password: process.env.RDS_PASSWORD,
        ssl: { rejectUnauthorized: false }
    });

    const sb = createClient(process.env.EXAM_SUPABASE_URL, process.env.EXAM_SUPABASE_SERVICE_ROLE_KEY);

    const conflictingRegs = ["GTST26100449", "GTST26100445"];
    console.log("Investigating candidates with different UUIDs for same Registration ID:\n");

    for (const reg of conflictingRegs) {
        console.log(`=== REGISTRATION ID: ${reg} ===`);
        const rdsCand = await rdsPool.query("SELECT * FROM exam_candidates WHERE registration_id = $1", [reg]);
        const { data: sbCand } = await sb.from("exam_candidates").select("*").eq("registration_id", reg);

        console.log("RDS candidate row:", rdsCand.rows[0]);
        console.log("Supabase candidate row:", sbCand ? sbCand[0] : null);

        const rdsId = rdsCand.rows[0]?.id;
        const sbId = sbCand?.[0]?.id;

        // Check sessions in RDS
        const rdsSessionsForRdsId = await rdsPool.query("SELECT id, status, started_at, submitted_at, total_score FROM exam_sessions WHERE candidate_id = $1", [rdsId]);
        const rdsSessionsForSbId = await rdsPool.query("SELECT id, status, started_at, submitted_at, total_score FROM exam_sessions WHERE candidate_id = $1", [sbId]);

        // Check sessions in Supabase
        const { data: sbSessionsForSbId } = await sb.from("exam_sessions").select("id, status, started_at, submitted_at, total_score").eq("candidate_id", sbId);
        const { data: sbSessionsForRdsId } = await sb.from("exam_sessions").select("id, status, started_at, submitted_at, total_score").eq("candidate_id", rdsId);

        console.log(`  RDS sessions for RDS candidate UUID (${rdsId}):`, rdsSessionsForRdsId.rows);
        console.log(`  RDS sessions for SB candidate UUID (${sbId}):`, rdsSessionsForSbId.rows);
        console.log(`  Supabase sessions for SB candidate UUID (${sbId}):`, sbSessionsForSbId);
        console.log(`  Supabase sessions for RDS candidate UUID (${rdsId}):`, sbSessionsForRdsId);
        console.log("");
    }

    await rdsPool.end();
}

checkCandidateConflicts().catch(console.error);

