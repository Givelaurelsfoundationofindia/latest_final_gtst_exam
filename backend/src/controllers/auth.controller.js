const registrationSupabase = require("../config/registrationSupabase");
const examSupabase = require("../config/examSupabase");
const { getActiveExam, getActiveExamForStudent, getExamDate, recordPresence, getFinishedActiveAttempt } = require("./_examShared");
const { isNonEmptyString, normalizeLoginId } = require("../utils/validation");
const {
    readStudentToken, issueStudentToken, acquireStudentSession,
    touchStudentSession, sessionRpc, SESSION_ACTIVE_BODY, SESSION_EXPIRED_BODY
} = require("../utils/studentSessions");

// Fallback only — used when the active exam has no exam_date configured
// yet (backend/sql/004_exam_date.sql added the column; existing exams
// start out NULL until an admin sets one via PUT /api/admin/exams/:id).
const FALLBACK_EXAM_DATE =
    process.env.EXAM_DATE || "2026-10-11";

// Fallback only — used if no ACTIVE exam exists in the exams table (e.g.
// the very first run, before 001_exam_schema.sql's seed has landed).
// Whenever an active exam exists, its live exam_name is used instead, so
// renaming the exam in the admin dashboard (PUT /api/admin/exams/:id)
// reaches every student's next login without a restart.
const FALLBACK_EXAM_NAME =
    "Global Talent Scholarship Test Plus · South India Level";


// ========================================
// LOGIN
// ========================================

const login = async (req, res) => {

    try {

        const { aadhaarNumber, dateOfBirth } = req.body || {};

        // Aadhaar is used only to verify the registration record. Never log
        // it or copy it into the exam database/session token.
        const aadhaarInput = typeof aadhaarNumber === "string" ? aadhaarNumber.replace(/\s+/g, "") : "";
        const dobInput = typeof dateOfBirth === "string" ? dateOfBirth.trim() : "";
        let normalizedDob = dobInput;
        if (/^\d{2}[-/]\d{2}[-/]\d{4}$/.test(dobInput)) {
            const [d, m, y] = dobInput.split(/[-/]/);
            normalizedDob = `${y}-${m}-${d}`;
        } else {
            const monMatch = dobInput.match(/^(\d{1,2})[-/ ]([A-Za-z]{3,9})[-/ ](\d{4})$/);
            if (monMatch) {
                const monthMap = {
                    jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
                    jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12"
                };
                const [, d, mon, y] = monMatch;
                const m = monthMap[mon.slice(0, 3).toLowerCase()];
                if (m) {
                    normalizedDob = `${y}-${m}-${d.padStart(2, "0")}`;
                }
            }
        }
        const validDob = /^\d{4}-\d{2}-\d{2}$/.test(normalizedDob)
            && !Number.isNaN(Date.parse(`${normalizedDob}T00:00:00Z`))
            && new Date(`${normalizedDob}T00:00:00Z`).toISOString().slice(0, 10) === normalizedDob;

        if (!/^\d{12}$/.test(aadhaarInput) || !validDob) {
            return res.status(400).json({
                success: false,
                message: "Enter a valid 12-digit Aadhaar number and Date of Birth"
            });
        }

        // Set these environment variables to the exact column names in the
        // live registration table. Defaults are aadhaar_number/date_of_birth.
        const aadhaarColumn = process.env.REGISTRATION_AADHAAR_COLUMN || "aadhaar_number";
        const dobColumn =
  process.env.REGISTRATION_DOB_COLUMN || "dob";
        const safeColumn = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
        if (!safeColumn.test(aadhaarColumn) || !safeColumn.test(dobColumn)) {
            console.error("Invalid registration identity column configuration");
            return res.status(500).json({ success: false, message: "Server configuration error" });
        }

        const { data: matches, error: studentError } = await registrationSupabase
            .from("registrations")
            .select("id, registration_id, hall_ticket_number, full_name, student_class, payment_status")
            .eq(aadhaarColumn, aadhaarInput)
            .eq(dobColumn, normalizedDob)
            .limit(2);

        if (studentError) {
            console.error("Student identity lookup error:", studentError.message || "unknown error");
            return res.status(500).json({
                success: false,
                message: "Unable to verify student. Please contact the exam helpdesk."
            });
        }
        if (matches?.length > 1) {
            console.error("Student identity lookup returned multiple matching registrations.");
            return res.status(409).json({ success: false, message: "Unable to uniquely verify this student. Please contact the exam helpdesk." });
        }
        const student = matches?.[0] ?? null;
        if (!student) {
            return res.status(401).json({ success: false, message: "Aadhaar number or Date of Birth is incorrect" });
        }

        // Only students with a verified successful payment in Registration Supabase
        // (payment_status = SUCCESS or PAID) are allowed to enter the exam.
        const VERIFIED_PAYMENT_STATUSES = new Set(["SUCCESS", "PAID"]);
        const normalizedPaymentStatus = typeof student.payment_status === "string"
            ? student.payment_status.trim().toUpperCase()
            : "";
        if (!VERIFIED_PAYMENT_STATUSES.has(normalizedPaymentStatus)) {
            return res.status(403).json({
                success: false,
                code: "PAYMENT_NOT_COMPLETED",
                paymentStatus: student.payment_status || "UNPAID",
                message: "Examination fee payment is not completed. Only students with successful payment can log in to the exam."
            });
        }

        // ========================================
        // 4. GET-OR-CREATE THE MATCHING EXAM CANDIDATE
        // ========================================
        //
        // The Exam Supabase never stores the Registration Supabase's own
        // uuid — registration_id (the shared text code, e.g.
        // "GTST26100094") is what ties the two systems together.
        // exam_candidates is this project's own minimal identity row,
        // created the first time a verified student reaches the exam
        // portal, and everything downstream (exam_sessions, exam_answers)
        // foreign-keys against its local id instead.

        // hall_ticket_number is included when backend/sql/005_settings_and_
        // presence.sql has been run (adds the column); on an unmigrated
        // database this upsert fails with an unknown-column error, and the
        // retry below drops just that field so login itself never breaks
        // over a column the admin dashboard's Live Students page merely
        // wants to display.
        let candidate;
        let candidateError;

        ({ data: candidate, error: candidateError } = await examSupabase
            .from("exam_candidates")
            .upsert(
                {
                    registration_id: student.registration_id,
                    full_name: student.full_name,
                    student_class: student.student_class,
                    hall_ticket_number: student.hall_ticket_number,
                    last_verified_at: new Date().toISOString()
                },
                { onConflict: "registration_id" }
            )
            .select("id")
            .single());

        if (candidateError) {
            console.warn("[login] exam_candidates upsert with hall_ticket_number failed, retrying without it (has 005_settings_and_presence.sql been run?):", candidateError.message || candidateError);

            ({ data: candidate, error: candidateError } = await examSupabase
                .from("exam_candidates")
                .upsert(
                    {
                        registration_id: student.registration_id,
                        full_name: student.full_name,
                        student_class: student.student_class,
                        last_verified_at: new Date().toISOString()
                    },
                    { onConflict: "registration_id" }
                )
                .select("id")
                .single());
        }

        if (candidateError || !candidate || !candidate.id) {
            console.error("Exam candidate upsert error or invalid candidate record:", candidateError, candidate);
            return res.status(500).json({
                success: false,
                message: "Unable to set up exam access"
            });
        }

        // ========================================
        // 4b. LIVE EXAM NAME
        // ========================================
        //
        // Queried fresh on every login — never cached — so a rename in
        // the admin dashboard shows up for the next student who logs in,
        // with no server restart involved.

        let examName = FALLBACK_EXAM_NAME;
        let examDate = FALLBACK_EXAM_DATE;
        try {
            const context = await getActiveExamForStudent(student.student_class);
            const activeExam = context?.exam || await getActiveExam();
            if (activeExam?.exam_name) {
                examName = activeExam.exam_name;
                // Separate, error-tolerant lookup — see getExamDate's
                // comment in _examShared.js for why this isn't just
                // folded into getActiveExam()'s own select().
                const liveExamDate = await getExamDate(activeExam.id);
                if (liveExamDate) examDate = liveExamDate;
            } else {
                console.warn("[auth.login] No ACTIVE exam found — falling back to the static exam name.");
            }
        } catch (examLookupError) {
            console.error("[auth.login] getActiveExam() failed, falling back to the static exam name/date:", examLookupError);
        }


        // ========================================
        // 5. ISSUE SESSION TOKEN
        // ========================================
        //
        // Every exam session/question/answer endpoint requires this token
        // (see backend/src/middleware/studentAuth.js) so a student can only
        // ever read or write their own data. It carries the exam-local
        // candidate id, not anything from the Registration Supabase.

        const secret = process.env.STUDENT_JWT_SECRET;

        if (!secret) {
            console.error("STUDENT_JWT_SECRET is not configured");
            return res.status(500).json({
                success: false,
                message: "Server error"
            });
        }

        // An expired token is accepted only here, after verifying the
        // student's registration credentials, to identify their original
        // device. It cannot restore a lease that a different device owns.
        const recoveryPayload = readStudentToken(req, { allowExpired: true });
        const activeSession = await acquireStudentSession(candidate, student, recoveryPayload);
        if (!activeSession?.active) {
            return res.status(409).json(SESSION_ACTIVE_BODY);
        }
        const { token } = activeSession;
        // A competing login must never reset the original device's
        // monitoring stage. Recovery preserves its current stage too.
        // A completed student logging in again stays COMPLETED for admins.
        if (!activeSession.resumed && !(await getFinishedActiveAttempt(candidate.id))) {
            await recordPresence(candidate.id, "LOGGED_IN");
        }


        // ========================================
        // 6. SUCCESSFUL LOGIN
        // ========================================

        return res.json({

            success: true,

            message:
                "Login successful",

            token,
            loginExpiresAt: activeSession.expiresAt,

            student: {

                registrationId:
                    student.registration_id,

                hallTicketNumber:
                    student.hall_ticket_number,

                name:
                    student.full_name,

                class:
                    student.student_class,

                examName:
                    examName,

                examDate:
                    examDate
            }
        });


    } catch (error) {

        console.error(
            "Login error:",
            error
        );

        return res.status(500).json({

            success: false,

            message:
                "Server error. Please try again."
        });
    }
};

const heartbeat = async (req, res) => {
    try {
        const { candidateId, registrationId, studentClass, loginSessionId, tokenExpiresAt } = req.student;
        let issued;
        // Refresh only near expiry, while the original device still owns
        // the database lease. A long running exam must not lose its JWT.
        if (tokenExpiresAt * 1000 - Date.now() <= 10 * 60 * 1000) {
            issued = issueStudentToken({ candidateId, registrationId, studentClass, loginSessionId });
        }
        // Middleware already validated/renewed a normal heartbeat. Only
        // token rotation needs a second database update.
        const result = issued
            ? await touchStudentSession({ candidateId, loginSessionId, exp: tokenExpiresAt }, issued.expiresAt)
            : { active: true, expiresAt: req.student.loginExpiresAt, serverTime: req.student.loginServerTime };
        if (!result?.active) return res.status(409).json(SESSION_EXPIRED_BODY);
        return res.json({
            success: true,
            serverTime: result.serverTime,
            expiresAt: result.expiresAt,
            ...(issued && { token: issued.token })
        });
    } catch (error) {
        console.error("[heartbeat] error:", error.message);
        return res.status(503).json({ success: false, code: "SESSION_UNAVAILABLE", message: "Unable to renew your session. Please retry shortly." });
    }
};

const logout = async (req, res) => {
    try {
        const payload = readStudentToken(req, { allowExpired: true });
        if (!payload) return res.status(401).json({ success: false, message: "Authentication required" });
        await sessionRpc("release_student_login_session", {
            p_candidate_id: payload.candidateId, p_login_session_id: payload.loginSessionId
        });
        return res.json({ success: true, message: "Logged out successfully" });
    } catch (error) {
        console.error("[logout] error:", error.message);
        return res.status(503).json({ success: false, message: "Unable to end your session. Please retry shortly." });
    }
};

module.exports = {
    login,
    heartbeat,
    logout
};
