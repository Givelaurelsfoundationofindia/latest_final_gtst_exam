/**
 * CLI utility to reset a student exam attempt by registration ID, hall ticket, or candidate ID.
 * Usage: node backend/scripts/resetStudentExamAttemptCli.js <registration_id_or_candidate_id> [reason]
 * Example: node backend/scripts/resetStudentExamAttemptCli.js GTST26100385 "Testing fresh start"
 */
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const supabase = require("../src/config/examSupabase");

async function resetCandidate(identifier, reason = "Admin CLI reset") {
    if (!identifier) {
        console.error("Usage: node resetStudentExamAttemptCli.js <registrationId_or_candidateId> [reason]");
        process.exit(1);
    }

    console.log(`Searching for candidate matching "${identifier}"...`);

    // Find candidate by registration_id or id or hall_ticket_number
    let { data: candidate, error: candErr } = await supabase
        .from("exam_candidates")
        .select("id, registration_id, full_name, student_class")
        .eq("registration_id", identifier)
        .maybeSingle();

    if (!candidate) {
        const { data: candById } = await supabase
            .from("exam_candidates")
            .select("id, registration_id, full_name, student_class")
            .eq("id", identifier)
            .maybeSingle();
        candidate = candById;
    }

    if (!candidate) {
        console.error(`Candidate "${identifier}" not found in exam_candidates.`);
        process.exit(1);
    }

    console.log(`Found Candidate: ${candidate.full_name} (${candidate.registration_id}), Class: ${candidate.student_class}`);

    const candidateId = candidate.id;

    // Find sessions
    const { data: sessions, error: sessErr } = await supabase
        .from("exam_sessions")
        .select("id, status, started_at, submitted_at")
        .eq("candidate_id", candidateId);

    const sessionIds = (sessions || []).map(s => s.id);
    console.log(`Found ${sessionIds.length} session(s) for candidate:`, sessionIds);

    for (const sid of sessionIds) {
        console.log(`Deleting attempt data for session ${sid}...`);
        await supabase.from("exam_answers").delete().eq("session_id", sid);
        await supabase.from("exam_attempt_questions").delete().eq("session_id", sid);
        await supabase.from("exam_events").delete().eq("session_id", sid);
        await supabase.from("proctoring_alerts").delete().eq("session_id", sid);
        await supabase.from("system_check_screenshots").delete().eq("session_id", sid);
        await supabase.from("exam_sessions").delete().eq("id", sid);
    }

    console.log("Cleaning up preflight, presence, invigilation, and device locks...");
    await supabase.from("system_check_screenshots").delete().eq("candidate_id", candidateId);
    await supabase.from("exam_preflight").delete().eq("candidate_id", candidateId);
    await supabase.from("live_invigilation_sessions").delete().eq("candidate_id", candidateId);
    await supabase.from("live_screen_shares").delete().eq("candidate_id", candidateId);
    await supabase.from("student_presence").delete().eq("candidate_id", candidateId);
    await supabase.from("student_login_sessions").delete().eq("candidate_id", candidateId);

    console.log(`SUCCESS: Student ${candidate.full_name} (${candidate.registration_id}) has been completely reset.`);
    console.log(`They can now log into the GTST+ app and start the exam completely fresh!`);
}

const target = process.argv[2];
const reason = process.argv[3] || "CLI manual reset";

resetCandidate(target, reason).catch((err) => {
    console.error("Reset failed:", err);
    process.exit(1);
});

