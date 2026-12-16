const dotenv = require("dotenv");
dotenv.config({ path: "/srv/gtst/app/backend/.env" });
const { Pool } = require("pg");
const { createClient } = require("@supabase/supabase-js");

async function checkAttemptQuestions() {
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

    const cols = await rdsPool.query(`
        SELECT column_name, data_type 
        FROM information_schema.columns 
        WHERE table_name = 'exam_attempt_questions'
        ORDER BY ordinal_position;
    `);
    console.log("exam_attempt_questions columns in RDS:", cols.rows.map(c => `${c.column_name} (${c.data_type})`));

    const pk = await rdsPool.query(`
        SELECT conname, pg_get_constraintdef(oid) 
        FROM pg_constraint 
        WHERE conrelid = 'exam_attempt_questions'::regclass;
    `);
    console.log("exam_attempt_questions constraints in RDS:", pk.rows.map(c => `${c.conname}: ${c.pg_get_constraintdef}`));

    // Count distinct sessions in exam_attempt_questions
    const rdsSessions = await rdsPool.query(`
        SELECT count(DISTINCT session_id) AS distinct_sessions, count(*) as total_rows 
        FROM exam_attempt_questions;
    `);
    console.log("RDS distinct sessions in exam_attempt_questions:", rdsSessions.rows[0]);

    const { count: sbCount } = await sbClient.from("exam_attempt_questions").select("*", { count: "exact", head: true });
    console.log("Supabase exam_attempt_questions count:", sbCount);

    await rdsPool.end();
}

checkAttemptQuestions().catch(console.error);

