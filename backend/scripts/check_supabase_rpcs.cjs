const dotenv = require("dotenv");
dotenv.config({ path: "/srv/gtst/app/backend/.env" });
const { createClient } = require("@supabase/supabase-js");

async function checkSupabaseRpcs() {
    const sb = createClient(process.env.EXAM_SUPABASE_URL, process.env.EXAM_SUPABASE_SERVICE_ROLE_KEY);
    const rpcs = [
        "acquire_student_login_session",
        "touch_student_login_session",
        "release_student_login_session",
        "assert_exam_login_session",
        "admin_release_student_login_session",
        "init_exam_attempt",
        "save_exam_answer",
        "submit_exam_attempt",
        "admin_exam_attempt_progress",
        "admin_monitoring_event_summary",
        "admin_pause_exam_session",
        "admin_resume_exam_session",
        "admin_force_submit_exam_session",
        "admin_terminate_exam_session",
        "admin_reset_exam_attempts",
        "admin_delete_exam_completely"
    ];

    console.log("Checking Supabase RPC availability:");
    for (const rpc of rpcs) {
        try {
            // Call with dummy arguments just to see if schema cache knows the function
            const { error } = await sb.rpc(rpc, {});
            if (error && error.code === "PGRST202") {
                console.log(`  ❌ ${rpc}: NOT IN SCHEMA CACHE (${error.message})`);
            } else if (error) {
                // If error is argument mismatch or runtime, the function EXISTS in Supabase!
                console.log(`  ✅ ${rpc}: EXISTS (signature checked, returned: ${error.message})`);
            } else {
                console.log(`  ✅ ${rpc}: EXISTS`);
            }
        } catch (err) {
            console.log(`  ❌ ${rpc}: ERROR ${err.message}`);
        }
    }
}

checkSupabaseRpcs().catch(console.error);

