const dotenv = require("dotenv");
dotenv.config({ path: "/srv/gtst/app/backend/.env" });
const { Pool } = require("pg");
const { createClient } = require("@supabase/supabase-js");

async function checkRdsOnlyAnswers() {
    const rdsPool = new Pool({
        host: process.env.RDS_HOST,
        port: process.env.RDS_PORT || 5432,
        database: process.env.RDS_DATABASE,
        user: process.env.RDS_USER,
        password: process.env.RDS_PASSWORD,
        ssl: { rejectUnauthorized: false }
    });

    const sb = createClient(process.env.EXAM_SUPABASE_URL, process.env.EXAM_SUPABASE_SERVICE_ROLE_KEY);

    // Fetch all answer IDs from Supabase in batches
    let sbAnswerIds = new Set();
    let from = 0;
    while (true) {
        const { data, error } = await sb.from("exam_answers").select("id").range(from, from + 999);
        if (error || !data || data.length === 0) break;
        data.forEach(a => sbAnswerIds.add(a.id));
        if (data.length < 1000) break;
        from += 1000;
    }

    const rdsAnswersRes = await rdsPool.query(`
        SELECT a.id, a.session_id, a.question_id, a.selected_option, s.status as session_status, c.registration_id, c.full_name
        FROM exam_answers a
        JOIN exam_sessions s ON s.id = a.session_id
        JOIN exam_candidates c ON c.id = s.candidate_id
    `);

    const rdsOnlyAnswers = rdsAnswersRes.rows.filter(a => !sbAnswerIds.has(a.id));
    console.log(`Total RDS-only answers: ${rdsOnlyAnswers.length}`);

    const sessionBreakdown = {};
    for (const a of rdsOnlyAnswers) {
        if (!sessionBreakdown[a.session_id]) {
            sessionBreakdown[a.session_id] = {
                sessionId: a.session_id,
                regId: a.registration_id,
                name: a.full_name,
                sessionStatus: a.session_status,
                answersCount: 0
            };
        }
        sessionBreakdown[a.session_id].answersCount++;
    }

    console.log(`RDS-only answers belong to ${Object.keys(sessionBreakdown).length} distinct session(s):\n`);
    for (const s of Object.values(sessionBreakdown)) {
        console.log(`  • Session ${s.sessionId}: ${s.answersCount} answers | Reg: ${s.regId} (${s.name}) | Status: ${s.sessionStatus}`);
    }

    await rdsPool.end();
}

checkRdsOnlyAnswers().catch(console.error);

