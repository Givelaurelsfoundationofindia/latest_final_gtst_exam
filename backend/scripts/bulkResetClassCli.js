/**
 * CLI utility to bulk reset all exam attempts for students of a given class.
 * Usage: node backend/scripts/bulkResetClassCli.js <class_number>
 * Example: node backend/scripts/bulkResetClassCli.js 6
 */
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const supabase = require("../src/config/examSupabase");

async function bulkResetClass(targetClass) {
    if (!targetClass) {
        console.error("Usage: node bulkResetClassCli.js <class_number>");
        process.exit(1);
    }

    console.log(`Searching for candidates in Class ${targetClass}...`);

    const { data: candidates, error: candErr } = await supabase
        .from("exam_candidates")
        .select("id, registration_id, full_name, student_class")
        .ilike("student_class", `%${targetClass}%`);

    if (candErr) {
        console.error("Database query failed:", candErr);
        process.exit(1);
    }

    if (!candidates || candidates.length === 0) {
        console.log(`No candidates found for Class ${targetClass}.`);
        return;
    }

    console.log(`Found ${candidates.length} candidate(s) in Class ${targetClass}.`);

    let resetCount = 0;
    for (const c of candidates) {
        const candidateId = c.id;
        const { data: sessions } = await supabase
            .from("exam_sessions")
            .select("id")
            .eq("candidate_id", candidateId);

        const sessionIds = (sessions || []).map(s => s.id);
        if (sessionIds.length > 0) {
            for (const sid of sessionIds) {
                await supabase.from("exam_answers").delete().eq("session_id", sid);
                await supabase.from("exam_attempt_questions").delete().eq("session_id", sid);
                await supabase.from("exam_events").delete().eq("session_id", sid);
                await supabase.from("proctoring_alerts").delete().eq("session_id", sid);
                await supabase.from("system_check_screenshots").delete().eq("session_id", sid);
                await supabase.from("exam_sessions").delete().eq("id", sid);
            }
        }
        await supabase.from("system_check_screenshots").delete().eq("candidate_id", candidateId);
        await supabase.from("exam_preflight").delete().eq("candidate_id", candidateId);
        await supabase.from("live_invigilation_sessions").delete().eq("candidate_id", candidateId);
        await supabase.from("live_screen_shares").delete().eq("candidate_id", candidateId);
        await supabase.from("student_presence").delete().eq("candidate_id", candidateId);
        await supabase.from("student_login_sessions").delete().eq("candidate_id", candidateId);

        resetCount++;
        console.log(`[${resetCount}/${candidates.length}] Reset attempt for ${c.full_name} (${c.registration_id})`);
    }

    console.log(`\nCOMPLETED: Reset exam attempts for ${resetCount} Class ${targetClass} students.`);
    console.log(`All Class ${targetClass} students can now take their exam completely fresh!`);
}

const targetClass = process.argv[2];
bulkResetClass(targetClass).catch(err => {
    console.error("Bulk reset failed:", err);
    process.exit(1);
});

