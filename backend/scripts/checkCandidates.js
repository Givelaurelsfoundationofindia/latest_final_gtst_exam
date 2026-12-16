const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const regDb = require("../src/config/registrationSupabase");
const examDb = require("../src/config/examSupabase");

(async () => {
    try {
        const { data: reg, error: regErr } = await regDb
            .from("registrations")
            .select("registration_id, full_name, student_class, hall_ticket_number, aadhaar_number, dob")
            .ilike("full_name", "%SANJAY%")
            .maybeSingle();
        console.log("Registration DB:", reg, "Error:", regErr);

        const { data: cand, error: candErr } = await examDb
            .from("exam_candidates")
            .select("*")
            .ilike("full_name", "%SANJAY%")
            .maybeSingle();
        console.log("Exam Candidates DB:", cand, "Error:", candErr);
    } catch (e) {
        console.error("Exception:", e);
    }
})();
