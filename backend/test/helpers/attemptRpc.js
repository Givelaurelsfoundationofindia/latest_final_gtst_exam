// Test-only transaction model. The actual migration is exercised separately
// in migration.test.js against PostgreSQL running locally through PGlite.
function attemptRpc(db, name, args) {
    const tables = db.tables;
    const now = new Date().toISOString();
    const result = (data) => ({ data: JSON.parse(JSON.stringify(data)), error: null });
    const sessions = tables.exam_sessions || [];
    const s = sessions.find((row) => row.id === args.p_session_id);
    const sequence = () => (tables.exam_attempt_questions || []).filter((q) => q.session_id === s?.id).sort((a, b) => a.position - b.position);
    const lease = (tables.student_login_sessions || []).find((row) => row.candidate_id === args.p_candidate_id);
    const validLease = lease && lease.login_session_id === args.p_login_session_id &&
        new Date(lease.expires_at).getTime() > Date.now() && new Date(lease.token_expires_at).getTime() > Date.now();
    const finalize = (session) => {
        if (!["IN_PROGRESS", "PAUSED", "SUBMITTED"].includes(session.status)) return { code: "NOT_IN_PROGRESS", status: session.status };
        if (!session.sequence_initialized_at) return { code: "SEQUENCE_REQUIRED" };
        const qs = (tables.exam_attempt_questions || []).filter((q) => q.session_id === session.id);
        const answers = (tables.exam_answers || []).filter((a) => a.session_id === session.id);
        if (["IN_PROGRESS", "PAUSED"].includes(session.status)) {
            let extraPause = 0;
            if (session.status === "PAUSED" && session.paused_at) {
                extraPause = Math.max(0, Math.floor((Date.now() - new Date(session.paused_at).getTime()) / 1000));
            }
            session.total_score = qs.reduce((score, q) => {
                const answer = answers.find((a) => a.question_id === q.question_id);
                return score + (answer?.selected_option === q.correct_option ? q.marks : 0);
            }, 0);
            session.max_score = qs.reduce((score, q) => score + q.marks, 0);
            Object.assign(session, {
                status: "SUBMITTED",
                submitted_at: now,
                last_activity_at: now,
                paused_at: null,
                total_paused_seconds: (session.total_paused_seconds || 0) + extraPause,
                question_started_at: null
            });
            tables.student_presence ||= [];
            const presence = tables.student_presence.find((row) => row.candidate_id === session.candidate_id);
            if (presence) Object.assign(presence, { stage: "COMPLETED", updated_at: now });
            else tables.student_presence.push({ candidate_id: session.candidate_id, stage: "COMPLETED", updated_at: now });
        }
        return { status: session.status, submittedAt: session.submitted_at,
            attemptedCount: answers.filter((a) => a.selected_option).length, totalQuestions: session.total_questions };
    };
    if (name === "expire_exam_attempts") {
        let count = 0;
        for (const session of sessions) {
            if (session.status === "IN_PROGRESS" && session.deadline_at <= now &&
                (!args.p_session_id || args.p_session_id === session.id)) {
                finalize(session); count++;
            }
        }
        return result(count);
    }
    if (name === "start_exam_attempt") {
        // Mirrors 019: create + initialize atomically, or keep nothing.
        if (!validLease) return result({ code: "ACTIVE_SESSION_REQUIRED" });
        const existing = sessions.find((row) => row.candidate_id === args.p_candidate_id && row.exam_id === args.p_exam_id);
        if (existing) return result({ created: false, session: existing });
        if (sessions.some((row) => row.candidate_id === args.p_candidate_id && row.status === "IN_PROGRESS")) {
            return result({ code: "OTHER_ATTEMPT_IN_PROGRESS" });
        }
        const created = { id: require("node:crypto").randomUUID(), candidate_id: args.p_candidate_id,
            exam_id: args.p_exam_id, class_id: args.p_class_id, status: "IN_PROGRESS",
            current_subject_index: 0, current_question_index: 0, seconds_per_question: args.p_seconds_per_question,
            started_at: now, question_started_at: now, last_activity_at: now, proctoring_warning_count: 0, created_at: now };
        tables.exam_sessions ||= [];
        tables.exam_sessions.push(created);
        const initialized = attemptRpc(db, "init_exam_attempt", { ...args, p_session_id: created.id });
        if (initialized.data?.code) {
            tables.exam_sessions = tables.exam_sessions.filter((row) => row !== created);
            tables.exam_attempt_questions = (tables.exam_attempt_questions || []).filter((row) => row.session_id !== created.id);
            return result({ code: initialized.data.code });
        }
        return result({ created: true, session: initialized.data });
    }
    if ([
        "admin_pause_exam_session",
        "admin_resume_exam_session",
        "admin_force_submit_exam_session",
        "admin_terminate_exam_session"
    ].includes(name)) {
        if (!s) return result({ code: "NOT_FOUND" });
        if (name === "admin_pause_exam_session") {
            if (s.status !== "IN_PROGRESS") return result({ code: "INVALID_STATUS", status: s.status });
            Object.assign(s, {
                status: "PAUSED",
                paused_at: now,
                pause_reason: String(args.p_reason || "Paused by administrator").trim().slice(0, 500),
                last_activity_at: now
            });
            return result({ success: true, previousStatus: "IN_PROGRESS", session: { ...s } });
        }
        if (name === "admin_resume_exam_session") {
            if (s.status !== "PAUSED") return result({ code: "INVALID_STATUS", status: s.status });
            const pausedSecs = s.paused_at
                ? Math.max(0, Math.floor((Date.now() - new Date(s.paused_at).getTime()) / 1000))
                : 0;
            Object.assign(s, {
                status: "IN_PROGRESS",
                paused_at: null,
                pause_reason: null,
                total_paused_seconds: (s.total_paused_seconds || 0) + pausedSecs,
                deadline_at: s.deadline_at ? new Date(new Date(s.deadline_at).getTime() + pausedSecs * 1000).toISOString() : null,
                question_started_at: s.question_started_at
                    ? new Date(new Date(s.question_started_at).getTime() + pausedSecs * 1000).toISOString()
                    : null,
                last_activity_at: now
            });
            return result({ success: true, previousStatus: "PAUSED", pausedSecondsAdded: pausedSecs, session: { ...s } });
        }
        if (name === "admin_force_submit_exam_session") {
            const prevStatus = s.status;
            if (!["IN_PROGRESS", "PAUSED"].includes(prevStatus)) {
                return result({ code: "INVALID_STATUS", status: prevStatus });
            }
            const res = finalize(s);
            if (res.code) return result(res);
            return result({ success: true, previousStatus: prevStatus, finalize: res, session: { ...s } });
        }
        if (name === "admin_terminate_exam_session") {
            const prevStatus = s.status;
            if (!["NOT_STARTED", "IN_PROGRESS", "PAUSED"].includes(prevStatus)) {
                return result({ code: "INVALID_STATUS", status: prevStatus });
            }
            const qs = (tables.exam_attempt_questions || []).filter((q) => q.session_id === s.id);
            const answers = (tables.exam_answers || []).filter((a) => a.session_id === s.id);
            const totalScore = s.sequence_initialized_at
                ? qs.reduce((score, q) => score + (answers.find((a) => a.question_id === q.question_id)?.selected_option === q.correct_option ? q.marks : 0), 0)
                : 0;
            const maxScore = s.sequence_initialized_at ? qs.reduce((sum, q) => sum + q.marks, 0) : 0;
            Object.assign(s, {
                status: "TERMINATED",
                terminated_at: now,
                termination_reason: String(args.p_reason || "Terminated by administrator").trim().slice(0, 500),
                terminated_by: args.p_admin_id || null,
                paused_at: null,
                pause_reason: null,
                question_started_at: null,
                last_activity_at: now,
                total_score: totalScore,
                max_score: maxScore
            });
            tables.student_presence ||= [];
            const presence = tables.student_presence.find((row) => row.candidate_id === s.candidate_id);
            if (presence) Object.assign(presence, { stage: "COMPLETED", updated_at: now });
            else tables.student_presence.push({ candidate_id: s.candidate_id, stage: "COMPLETED", updated_at: now });
            return result({ success: true, previousStatus: prevStatus, session: { ...s } });
        }
    }
    if (name === "save_versioned_exam_answer") {
        const bypassLease = Boolean(args.p_bypass_lease);
        if (!bypassLease && !validLease) return result({ code: "ACTIVE_SESSION_REQUIRED" });
        if (!s) return result({ code: "NOT_FOUND" });
        if (s.candidate_id !== args.p_candidate_id) return result({ code: "FORBIDDEN" });
        if (args.p_selected_option != null && !["A", "B", "C", "D"].includes(args.p_selected_option)) {
            return result({ code: "INVALID_OPTION" });
        }
        const effVersion = Math.max(1, Number(args.p_answer_version || 1));
        tables.exam_answers ||= [];
        if (args.p_event_id) {
            const eventMatch = tables.exam_answers.find((a) => a.session_id === s.id && a.event_id === args.p_event_id);
            if (eventMatch) {
                if ((eventMatch.selected_option ?? null) !== (args.p_selected_option ?? null)) {
                    return result({ code: "MUTATION_CONFLICT", message: "Conflicting answer selection for existing event_id" });
                }
                return result({
                    status: s.status,
                    idempotentReplay: true,
                    saved: true,
                    selectedOption: eventMatch.selected_option,
                    answerVersion: eventMatch.answer_version || 1,
                    eventId: eventMatch.event_id,
                    currentPosition: s.current_position,
                    examComplete: s.status === "SUBMITTED",
                    submittedAt: s.submitted_at || null,
                    serverTime: now,
                    session: { ...s }
                });
            }
        }
        if (s.status !== "IN_PROGRESS" && !bypassLease) return result({ code: "NOT_IN_PROGRESS", status: s.status });
        if (!s.sequence_initialized_at) return result({ code: "SEQUENCE_REQUIRED" });
        const seq = sequence();
        const q = bypassLease
            ? seq.find((row) => row.question_id === args.p_question_id)
            : (seq.find((row) => row.position === s.current_position && row.question_id === args.p_question_id) ||
               (!args.p_advance ? seq.find((row) => row.question_id === args.p_question_id && row.position <= s.current_position) : null));
        if (!q) return result({ code: "STALE_QUESTION" });

        const existing = tables.exam_answers.find((a) => a.session_id === s.id && a.question_id === q.question_id);
        if (existing && Number(existing.answer_version || 1) > effVersion) {
            return result({
                status: s.status,
                saved: false,
                staleVersionIgnored: true,
                selectedOption: existing.selected_option,
                answerVersion: existing.answer_version,
                serverTime: now
            });
        }

        const advance = Boolean(args.p_advance);
        const option = advance && args.p_selected_option == null && existing ? existing.selected_option : (args.p_selected_option ?? null);
        const answerRow = {
            id: existing?.id || require("node:crypto").randomUUID(),
            session_id: s.id,
            candidate_id: s.candidate_id,
            question_id: q.question_id,
            subject_id: q.subject_id,
            selected_option: option,
            is_attempted: option != null,
            is_correct: option === q.correct_option,
            time_spent_seconds: 1,
            answered_at: now,
            updated_at: now,
            answer_version: effVersion,
            event_id: args.p_event_id || existing?.event_id || null,
            shard_id: args.p_shard_id || s.shard_id || null
        };
        if (existing) Object.assign(existing, answerRow);
        else tables.exam_answers.push(answerRow);
        s.last_activity_at = now;

        if (!advance || q.position < s.current_position) {
            return result({
                status: s.status,
                saved: true,
                selectedOption: option,
                answerVersion: effVersion,
                eventId: args.p_event_id || null,
                serverTime: now
            });
        }
        s.current_position += 1;
        const next = seq.find((row) => row.position === s.current_position);
        Object.assign(s, {
            current_subject_index: next?.subject_index ?? s.current_subject_index + 1,
            current_question_index: next?.question_index ?? 0,
            question_started_at: next ? now : null
        });
        const resp = {
            status: s.status,
            saved: true,
            selectedOption: option,
            answerVersion: effVersion,
            eventId: args.p_event_id || null,
            currentPosition: s.current_position,
            nextSubjectIndex: next?.subject_index ?? null,
            nextQuestionIndex: next?.question_index ?? null,
            sectionComplete: Boolean(next && next.subject_index !== q.subject_index),
            examComplete: !next,
            timedOut: false,
            serverTime: now,
            session: { ...s }
        };
        return result(next ? resp : { ...resp, ...finalize(s), autoSubmitted: true });
    }
    if (!["init_exam_attempt", "save_exam_answer", "submit_exam_attempt", "block_exam_attempt"].includes(name)) return undefined;
    if (!validLease) return result({ code: "ACTIVE_SESSION_REQUIRED" });
    if (!s) return result({ code: "NOT_FOUND" });
    if (s.candidate_id !== args.p_candidate_id) return result({ code: "FORBIDDEN" });
    if (name === "init_exam_attempt") {
        if (s.sequence_initialized_at || s.status !== "IN_PROGRESS") return result(s);
        const exam = tables.exams.find((e) => e.id === s.exam_id);
        if (!(tables.classes || []).some((c) => c.id === s.class_id && c.exam_id === s.exam_id)) return result({ code: "INVALID_EXAM_CLASS" });
        const subjects = tables.subjects.filter((subject) => subject.class_id === s.class_id).sort((a, b) => a.display_order - b.display_order);
        const rows = [];
        subjects.forEach((subject, subjectIndex) => {
            const questions = tables.questions.filter((q) => q.subject_id === subject.id && (q.status || "ACTIVE") === "ACTIVE")
                .sort((a, b) => a.question_number - b.question_number);
            if (exam.randomize_questions && s.current_subject_index === 0 && s.current_question_index === 0 &&
                !(tables.exam_answers || []).some((a) => a.session_id === s.id)) {
                for (let index = questions.length - 1; index > 0; index--) {
                    const randomIndex = Math.floor(Math.random() * (index + 1));
                    [questions[index], questions[randomIndex]] = [questions[randomIndex], questions[index]];
                }
            }
            questions.forEach((q, questionIndex) => rows.push({
                ...q, question_id: q.id, session_id: s.id, position: rows.length,
                subject_index: subjectIndex, question_index: questionIndex,
                subject_key: subject.subject_key, subject_name: subject.subject_name
            }));
        });
        if (!rows.length) return result({ code: "NO_QUESTIONS" });
        tables.exam_attempt_questions ||= [];
        tables.exam_attempt_questions.push(...rows);
        const initial = rows.find((q) => q.subject_index === s.current_subject_index && q.question_index === s.current_question_index);
        const position = initial?.position ?? (s.current_subject_index === 0 && s.current_question_index === 0 ? 0 : rows.length);
        const first = rows[position];
        const seconds = Math.max(1, s.seconds_per_question ?? exam.seconds_per_question);
        let deadline = new Date(s.started_at || now).getTime() + rows.length * seconds * 1000;
        if (exam.exam_start_at && exam.duration_minutes != null) deadline = Math.min(deadline, new Date(exam.exam_start_at).getTime() + exam.duration_minutes * 60000);
        Object.assign(s, { sequence_initialized_at: now, current_position: position, total_questions: rows.length,
            deadline_at: new Date(deadline).toISOString(), seconds_per_question: seconds,
            current_subject_index: first?.subject_index ?? s.current_subject_index,
            current_question_index: first?.question_index ?? s.current_question_index,
            question_started_at: first ? s.question_started_at || now : null,
            max_score: rows.reduce((sum, q) => sum + q.marks, 0) });
        return result(s);
    }
    if (name === "submit_exam_attempt") {
        if (s.status === "PAUSED") return result({ code: "NOT_IN_PROGRESS", status: s.status });
        return result(finalize(s));
    }
    if (name === "block_exam_attempt") {
        // Mirrors 019: only a running attempt can become BLOCKED.
        if (["IN_PROGRESS", "NOT_STARTED"].includes(s.status)) {
            Object.assign(s, { status: "BLOCKED", last_activity_at: now, question_started_at: null,
                proctoring_warning_count: Math.max(s.proctoring_warning_count || 0, args.p_max_warnings) });
        }
        return result({ status: s.status, blocked: s.status === "BLOCKED",
            warningCount: s.proctoring_warning_count, submittedAt: s.submitted_at || null });
    }
    if (args.p_selected_option != null && !["A", "B", "C", "D"].includes(args.p_selected_option)) return result({ code: "INVALID_OPTION" });
    if (s.status !== "IN_PROGRESS") return result({ code: "NOT_IN_PROGRESS", status: s.status });
    if (!s.sequence_initialized_at) return result({ code: "SEQUENCE_REQUIRED" });
    if (s.deadline_at <= now) return result({ ...finalize(s), autoSubmitted: true, examComplete: true, timedOut: true });
    const q = sequence().find((row) => row.position === s.current_position);
    if (!q || q.question_id !== args.p_question_id) return result({ code: "STALE_QUESTION" });
    const expired = Date.now() >= new Date(s.question_started_at).getTime() + s.seconds_per_question * 1000;
    const advance = args.p_advance ?? true;
    tables.exam_answers ||= [];
    const existing = tables.exam_answers.find((a) => a.session_id === s.id && a.question_id === q.question_id);
    const option = expired ? existing?.selected_option ?? null :
        advance && args.p_selected_option == null && existing ? existing.selected_option : args.p_selected_option;
    if (expired && !advance) return result({ code: "QUESTION_EXPIRED" });
    const answer = { session_id: s.id, question_id: q.question_id, subject_id: q.subject_id,
        selected_option: option, is_attempted: option != null, is_correct: option === q.correct_option,
        time_spent_seconds: Math.max(0, Math.min(s.seconds_per_question, Math.floor((Date.now() - new Date(s.question_started_at).getTime()) / 1000))),
        answered_at: now };
    if (existing) Object.assign(existing, answer); else tables.exam_answers.push(answer);
    s.last_activity_at = now;
    if (!advance) return result({ status: s.status, selectedOption: option, serverTime: now });
    s.current_position += 1;
    const next = sequence().find((row) => row.position === s.current_position);
    Object.assign(s, { current_subject_index: next?.subject_index ?? s.current_subject_index + 1,
        current_question_index: next?.question_index ?? 0, question_started_at: next ? now : null });
    const response = { status: s.status, currentPosition: s.current_position,
        nextSubjectIndex: next?.subject_index ?? null, nextQuestionIndex: next?.question_index ?? null,
        sectionComplete: Boolean(next && next.subject_index !== q.subject_index), examComplete: !next,
        timedOut: expired, serverTime: now, session: { ...s } };
    return result(next ? response : { ...response, ...finalize(s), autoSubmitted: true });
}

module.exports = { attemptRpc };
