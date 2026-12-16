const dotenv = require("dotenv");
dotenv.config({ path: "/srv/gtst/app/backend/.env" });
const { createClient } = require("@supabase/supabase-js");

async function checkSupabaseRpcsWithArgs() {
    const sb = createClient(process.env.EXAM_SUPABASE_URL, process.env.EXAM_SUPABASE_SERVICE_ROLE_KEY);
    const dummyUuid = "00000000-0000-0000-0000-000000000000";
    const dummyDate = new Date().toISOString();

    const testCalls = [
        { name: "acquire_student_login_session", args: { p_candidate_id: dummyUuid, p_login_session_id: dummyUuid, p_token_expires_at: dummyDate } },
        { name: "touch_student_login_session", args: { p_candidate_id: dummyUuid, p_login_session_id: dummyUuid, p_token_expires_at: dummyDate } },
        { name: "release_student_login_session", args: { p_candidate_id: dummyUuid, p_login_session_id: dummyUuid } },
        { name: "assert_exam_login_session", args: { p_candidate_id: dummyUuid, p_login_session_id: dummyUuid } },
        { name: "admin_release_student_login_session", args: { p_candidate_id: dummyUuid } },
        { name: "init_exam_attempt", args: { p_session_id: dummyUuid, p_candidate_id: dummyUuid, p_login_session_id: dummyUuid } },
        { name: "save_exam_answer", args: { p_session_id: dummyUuid, p_candidate_id: dummyUuid, p_login_session_id: dummyUuid, p_question_id: dummyUuid, p_selected_option: "A" } },
        { name: "submit_exam_attempt", args: { p_session_id: dummyUuid, p_candidate_id: dummyUuid, p_login_session_id: dummyUuid } },
        { name: "admin_exam_attempt_progress", args: { p_session_ids: [dummyUuid] } },
        { name: "admin_monitoring_event_summary", args: { p_session_ids: [dummyUuid] } },
        { name: "admin_pause_exam_session", args: { p_session_id: dummyUuid, p_admin_id: dummyUuid, p_reason: "test" } },
        { name: "admin_resume_exam_session", args: { p_session_id: dummyUuid, p_admin_id: dummyUuid } },
        { name: "admin_force_submit_exam_session", args: { p_session_id: dummyUuid, p_admin_id: dummyUuid, p_reason: "test" } },
        { name: "admin_terminate_exam_session", args: { p_session_id: dummyUuid, p_admin_id: dummyUuid, p_reason: "test" } },
        { name: "admin_reset_exam_attempts", args: { p_exam_id: dummyUuid } },
        { name: "admin_delete_exam_completely", args: { p_exam_id: dummyUuid } }
    ];

    console.log("Checking Supabase RPC availability with exact signatures:\n");
    for (const item of testCalls) {
        try {
            const { data, error } = await sb.rpc(item.name, item.args);
            if (error && error.code === "PGRST202") {
                console.log(`  ❌ ${item.name}: MISSING in Supabase (${error.message})`);
            } else if (error) {
                // If it returns a business logic error (like NOT_FOUND or empty), function EXISTS!
                console.log(`  ✅ ${item.name}: EXISTS (returned code: ${error.code || error.message})`);
            } else {
                console.log(`  ✅ ${item.name}: EXISTS (executed OK, returned: ${JSON.stringify(data)})`);
            }
        } catch (err) {
            console.log(`  ❌ ${item.name}: ERROR ${err.message}`);
        }
    }
}

checkSupabaseRpcsWithArgs().catch(console.error);

