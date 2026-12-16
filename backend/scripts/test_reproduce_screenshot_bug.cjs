const dotenv = require("dotenv");
dotenv.config({ path: "/srv/gtst/app/backend/.env" });
const supabase = require("../src/config/examSupabase");

async function testGetScreenshot() {
    const candidateId = "f2632235-67a4-490e-a1b0-b71a923aded8"; // Ravada Yamini kavya
    const examId = "f15426d9-2a3c-49c6-bcfd-e340f8fe6111"; // GTST+ MOCK EXAM 2

    console.log("Testing getScreenshotCapturedAt with current DualDatabaseService:");
    const res = await supabase
        .from("system_check_screenshots")
        .select("captured_at")
        .eq("candidate_id", candidateId)
        .eq("exam_id", examId)
        .maybeSingle();

    console.log("Result of .select('captured_at'):", res);

    console.log("\nTesting with .select('id, captured_at'):");
    const res2 = await supabase
        .from("system_check_screenshots")
        .select("id, captured_at")
        .eq("candidate_id", candidateId)
        .eq("exam_id", examId)
        .maybeSingle();

    console.log("Result of .select('id, captured_at'):", res2);
}

testGetScreenshot().catch(console.error);

