-- ============================================================================
-- Migration 031: Four-AWS-Account Multi-Shard Allocation, Answer Versioning &
--                Durable Journal / Audit Support
--
-- Additive, idempotent migration preserving all existing GTST tables, records,
-- triggers, and RPCs (001..030).
-- ============================================================================
BEGIN;

-- 1. Track assigned shard & backend on exam_sessions
ALTER TABLE public.exam_sessions
    ADD COLUMN IF NOT EXISTS shard_id TEXT,
    ADD COLUMN IF NOT EXISTS backend_id TEXT;

CREATE INDEX IF NOT EXISTS idx_exam_sessions_shard_id
    ON public.exam_sessions(shard_id)
    WHERE shard_id IS NOT NULL;

-- 2. Extend exam_answers with student ownership anchor, monotonic version,
--    idempotent event_id, shard_id, and updated_at timestamp
ALTER TABLE public.exam_answers
    ADD COLUMN IF NOT EXISTS candidate_id UUID REFERENCES public.exam_candidates(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS answer_version BIGINT NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS event_id TEXT,
    ADD COLUMN IF NOT EXISTS shard_id TEXT,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- Backfill candidate_id on any pre-existing exam_answers rows safely
UPDATE public.exam_answers a
SET candidate_id = s.candidate_id
FROM public.exam_sessions s
WHERE a.session_id = s.id
  AND a.candidate_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_exam_answers_session_event_unique
    ON public.exam_answers(session_id, event_id)
    WHERE event_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_exam_answers_candidate_session
    ON public.exam_answers(candidate_id, session_id);

-- 3. Coordinator Fallback Registry Table (used when DynamoDB is not enabled)
CREATE TABLE IF NOT EXISTS public.gtst_student_allocations (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    student_id          TEXT NOT NULL,
    exam_id             TEXT NOT NULL,
    candidate_id        UUID,
    shard_id            TEXT NOT NULL,
    backend_id          TEXT NOT NULL,
    session_id          UUID,
    allocation_status   TEXT NOT NULL DEFAULT 'ACTIVE'
                            CHECK (allocation_status IN ('ACTIVE', 'RECOVERING', 'SUBMITTED', 'RELEASED')),
    assigned_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    assignment_locked   BOOLEAN NOT NULL DEFAULT true,
    last_recovery_at    TIMESTAMPTZ,
    metadata            JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (student_id, exam_id)
);

CREATE INDEX IF NOT EXISTS idx_gtst_allocations_shard
    ON public.gtst_student_allocations(shard_id, allocation_status);
CREATE INDEX IF NOT EXISTS idx_gtst_allocations_session
    ON public.gtst_student_allocations(session_id)
    WHERE session_id IS NOT NULL;

-- 4. Durable Answer Journal Table (PostgreSQL coordinator fallback / mirror)
CREATE TABLE IF NOT EXISTS public.gtst_answer_journal (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id            TEXT NOT NULL UNIQUE,
    session_id          UUID NOT NULL,
    student_id          TEXT NOT NULL,
    candidate_id        UUID NOT NULL,
    exam_id             TEXT NOT NULL,
    question_id         UUID NOT NULL,
    selected_answer     CHAR(1) CHECK (selected_answer IN ('A', 'B', 'C', 'D')),
    answer_version      BIGINT NOT NULL DEFAULT 1,
    advance             BOOLEAN NOT NULL DEFAULT false,
    shard_id            TEXT NOT NULL,
    sync_status         TEXT NOT NULL DEFAULT 'PENDING'
                            CHECK (sync_status IN ('PENDING', 'SYNCED', 'FAILED', 'DLQ')),
    retry_count         INTEGER NOT NULL DEFAULT 0,
    last_error          TEXT,
    server_timestamp    TIMESTAMPTZ NOT NULL DEFAULT now(),
    synced_at           TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_gtst_answer_journal_session
    ON public.gtst_answer_journal(session_id, question_id, answer_version DESC);
CREATE INDEX IF NOT EXISTS idx_gtst_answer_journal_pending
    ON public.gtst_answer_journal(shard_id, server_timestamp ASC)
    WHERE sync_status IN ('PENDING', 'FAILED');

-- 5. Multi-Shard Audit Log Table
CREATE TABLE IF NOT EXISTS public.gtst_shard_audit_logs (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    action_type         TEXT NOT NULL,
    student_id          TEXT,
    session_id          UUID,
    shard_id            TEXT,
    backend_id          TEXT,
    details             JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gtst_shard_audit_created
    ON public.gtst_shard_audit_logs(created_at DESC);

-- 6. Versioned, Idempotent, Session-Ownership-Enforced Answer Persistence RPC
CREATE OR REPLACE FUNCTION public.save_versioned_exam_answer(
    p_session_id        UUID,
    p_candidate_id      UUID,
    p_login_session_id  UUID,
    p_question_id       UUID,
    p_selected_option   TEXT,
    p_answer_version    BIGINT DEFAULT 1,
    p_event_id          TEXT DEFAULT NULL,
    p_shard_id          TEXT DEFAULT NULL,
    p_advance           BOOLEAN DEFAULT false,
    p_bypass_lease      BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    s               public.exam_sessions%ROWTYPE;
    q               public.exam_attempt_questions%ROWTYPE;
    nq              public.exam_attempt_questions%ROWTYPE;
    existing_ans    public.exam_answers%ROWTYPE;
    event_ans       public.exam_answers%ROWTYPE;
    stamp           TIMESTAMPTZ;
    expired         BOOLEAN;
    opt             TEXT;
    eff_version     BIGINT;
    result          JSONB;
BEGIN
    IF NOT COALESCE(p_bypass_lease, false) THEN
        IF NOT public.assert_exam_login_session(p_candidate_id, p_login_session_id) THEN
            RETURN jsonb_build_object('code', 'ACTIVE_SESSION_REQUIRED');
        END IF;
    END IF;

    SELECT * INTO s FROM public.exam_sessions WHERE id = p_session_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('code', 'NOT_FOUND');
    END IF;

    -- Strict cross-student isolation: never write an answer into another student's session
    IF s.candidate_id <> p_candidate_id THEN
        RETURN jsonb_build_object('code', 'FORBIDDEN');
    END IF;

    IF p_selected_option IS NOT NULL AND p_selected_option NOT IN ('A', 'B', 'C', 'D') THEN
        RETURN jsonb_build_object('code', 'INVALID_OPTION');
    END IF;

    stamp := clock_timestamp();
    eff_version := GREATEST(COALESCE(p_answer_version, 1), 1);

    -- 1. Event ID idempotency check (safe duplicate network / SQS retry)
    IF p_event_id IS NOT NULL AND length(trim(p_event_id)) > 0 THEN
        SELECT * INTO event_ans
        FROM public.exam_answers
        WHERE session_id = s.id AND event_id = p_event_id;

        IF FOUND THEN
            IF (event_ans.selected_option IS DISTINCT FROM p_selected_option) THEN
                RETURN jsonb_build_object(
                    'code', 'MUTATION_CONFLICT',
                    'message', 'Conflicting answer selection for existing event_id'
                );
            END IF;
            RETURN jsonb_build_object(
                'status', s.status,
                'idempotentReplay', true,
                'saved', true,
                'selectedOption', event_ans.selected_option,
                'answerVersion', event_ans.answer_version,
                'eventId', event_ans.event_id,
                'currentPosition', s.current_position,
                'examComplete', (s.status = 'SUBMITTED'),
                'submittedAt', s.submitted_at,
                'serverTime', stamp,
                'session', to_jsonb(s)
            );
        END IF;
    END IF;

    IF s.status = 'PAUSED' THEN
        RETURN jsonb_build_object('code', 'EXAM_PAUSED', 'status', s.status);
    END IF;
    IF s.status = 'TERMINATED' THEN
        RETURN jsonb_build_object('code', 'EXAM_TERMINATED', 'status', s.status);
    END IF;
    IF s.status <> 'IN_PROGRESS' AND NOT COALESCE(p_bypass_lease, false) THEN
        RETURN jsonb_build_object('code', 'NOT_IN_PROGRESS', 'status', s.status);
    END IF;
    IF s.status = 'BLOCKED' THEN
        RETURN jsonb_build_object('code', 'NOT_IN_PROGRESS', 'status', s.status);
    END IF;
    IF s.sequence_initialized_at IS NULL THEN
        RETURN jsonb_build_object('code', 'SEQUENCE_REQUIRED');
    END IF;

    -- Auto-finalize overdue interactive attempts
    IF NOT COALESCE(p_bypass_lease, false) AND stamp >= s.deadline_at THEN
        RETURN public.finalize_exam_attempt(s.id)
            || jsonb_build_object('autoSubmitted', true, 'examComplete', true, 'timedOut', true);
    END IF;

    -- Validate question belongs to this session's frozen sequence
    IF COALESCE(p_bypass_lease, false) THEN
        SELECT * INTO q
        FROM public.exam_attempt_questions
        WHERE session_id = s.id AND question_id = p_question_id;
        IF NOT FOUND THEN
            RETURN jsonb_build_object('code', 'STALE_QUESTION');
        END IF;
        expired := false;
    ELSE
        SELECT * INTO q
        FROM public.exam_attempt_questions
        WHERE session_id = s.id AND position = s.current_position;
        IF NOT FOUND OR q.question_id <> p_question_id THEN
            -- Allow non-advancing versioned retry on an already-visited question only if version check runs
            IF NOT p_advance THEN
                SELECT * INTO q
                FROM public.exam_attempt_questions
                WHERE session_id = s.id AND question_id = p_question_id AND position <= s.current_position;
            END IF;
            IF NOT FOUND OR q.question_id <> p_question_id THEN
                RETURN jsonb_build_object('code', 'STALE_QUESTION');
            END IF;
        END IF;
        expired := s.question_started_at IS NOT NULL
            AND stamp >= s.question_started_at + make_interval(secs => s.seconds_per_question);
    END IF;

    -- 2. Monotonic version guard: prevent older retries from overwriting newer answers
    SELECT * INTO existing_ans
    FROM public.exam_answers
    WHERE session_id = s.id AND question_id = q.question_id
    FOR UPDATE;

    IF FOUND AND existing_ans.answer_version > eff_version THEN
        RETURN jsonb_build_object(
            'status', s.status,
            'saved', false,
            'staleVersionIgnored', true,
            'selectedOption', existing_ans.selected_option,
            'answerVersion', existing_ans.answer_version,
            'serverTime', stamp
        );
    END IF;

    opt := CASE
        WHEN expired THEN existing_ans.selected_option
        WHEN p_advance AND p_selected_option IS NULL AND existing_ans.id IS NOT NULL THEN existing_ans.selected_option
        ELSE p_selected_option
    END;

    IF expired AND NOT p_advance THEN
        RETURN jsonb_build_object('code', 'QUESTION_EXPIRED');
    END IF;

    INSERT INTO public.exam_answers (
        session_id, candidate_id, question_id, subject_id,
        selected_option, is_attempted, is_correct,
        time_spent_seconds, answered_at, updated_at,
        answer_version, event_id, shard_id
    )
    VALUES (
        s.id, s.candidate_id, q.question_id, q.subject_id,
        opt, opt IS NOT NULL, COALESCE(opt = q.correct_option, false),
        CASE
            WHEN s.question_started_at IS NULL THEN 0
            ELSE GREATEST(0, LEAST(s.seconds_per_question, floor(extract(epoch FROM stamp - s.question_started_at))::integer))
        END,
        stamp, stamp,
        eff_version, p_event_id, COALESCE(p_shard_id, s.shard_id)
    )
    ON CONFLICT (session_id, question_id) DO UPDATE
    SET candidate_id       = EXCLUDED.candidate_id,
        selected_option    = EXCLUDED.selected_option,
        is_attempted       = EXCLUDED.is_attempted,
        is_correct         = EXCLUDED.is_correct,
        time_spent_seconds = EXCLUDED.time_spent_seconds,
        answered_at        = EXCLUDED.answered_at,
        updated_at         = EXCLUDED.updated_at,
        answer_version     = EXCLUDED.answer_version,
        event_id           = COALESCE(EXCLUDED.event_id, public.exam_answers.event_id),
        shard_id           = COALESCE(EXCLUDED.shard_id, public.exam_answers.shard_id)
    WHERE EXCLUDED.answer_version >= public.exam_answers.answer_version;

    IF s.shard_id IS NULL AND p_shard_id IS NOT NULL THEN
        UPDATE public.exam_sessions SET shard_id = p_shard_id WHERE id = s.id;
        s.shard_id := p_shard_id;
    END IF;

    -- Re-score if journal replay arrived on an already-submitted session
    IF COALESCE(p_bypass_lease, false) AND s.status = 'SUBMITTED' THEN
        UPDATE public.exam_sessions
        SET total_score = (
                SELECT COALESCE(SUM(CASE WHEN a.selected_option = aq.correct_option THEN aq.marks ELSE 0 END), 0)
                FROM public.exam_attempt_questions aq
                LEFT JOIN public.exam_answers a ON a.session_id = aq.session_id AND a.question_id = aq.question_id
                WHERE aq.session_id = s.id
            ),
            last_activity_at = stamp
        WHERE id = s.id
        RETURNING * INTO s;

        RETURN jsonb_build_object(
            'status', s.status,
            'saved', true,
            'reconciledSubmitted', true,
            'selectedOption', opt,
            'answerVersion', eff_version,
            'eventId', p_event_id,
            'serverTime', stamp,
            'session', to_jsonb(s)
        );
    END IF;

    IF NOT p_advance OR q.position < s.current_position THEN
        UPDATE public.exam_sessions SET last_activity_at = stamp WHERE id = s.id;
        RETURN jsonb_build_object(
            'status', s.status,
            'saved', true,
            'selectedOption', opt,
            'answerVersion', eff_version,
            'eventId', p_event_id,
            'serverTime', stamp
        );
    END IF;

    SELECT * INTO nq
    FROM public.exam_attempt_questions
    WHERE session_id = s.id AND position = s.current_position + 1;

    UPDATE public.exam_sessions
    SET current_position       = current_position + 1,
        current_subject_index  = COALESCE(nq.subject_index, s.current_subject_index + 1),
        current_question_index = COALESCE(nq.question_index, 0),
        question_started_at    = CASE WHEN nq.question_id IS NOT NULL THEN stamp ELSE NULL END,
        last_activity_at       = stamp
    WHERE id = s.id
    RETURNING * INTO s;

    result := jsonb_build_object(
        'status', s.status,
        'saved', true,
        'selectedOption', opt,
        'answerVersion', eff_version,
        'eventId', p_event_id,
        'currentPosition', s.current_position,
        'nextSubjectIndex', nq.subject_index,
        'nextQuestionIndex', nq.question_index,
        'sectionComplete', nq.subject_index IS NOT NULL AND nq.subject_index <> q.subject_index,
        'examComplete', nq.question_id IS NULL,
        'timedOut', expired,
        'serverTime', stamp,
        'session', to_jsonb(s)
    );

    IF nq.question_id IS NULL THEN
        result := result || public.finalize_exam_attempt(s.id) || jsonb_build_object('autoSubmitted', true);
    END IF;

    RETURN result;
END;
$$;

-- 7. Security: Row-Level Security & Least-Privilege Grants
ALTER TABLE public.gtst_student_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gtst_answer_journal ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gtst_shard_audit_logs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.gtst_student_allocations, public.gtst_answer_journal, public.gtst_shard_audit_logs
    FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.save_versioned_exam_answer(UUID, UUID, UUID, UUID, TEXT, BIGINT, TEXT, TEXT, BOOLEAN, BOOLEAN)
    FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.gtst_student_allocations, public.gtst_answer_journal, public.gtst_shard_audit_logs
    TO service_role;

GRANT EXECUTE ON FUNCTION public.save_versioned_exam_answer(UUID, UUID, UUID, UUID, TEXT, BIGINT, TEXT, TEXT, BOOLEAN, BOOLEAN)
    TO service_role;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gtst_app_user') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE
            ON public.gtst_student_allocations, public.gtst_answer_journal, public.gtst_shard_audit_logs
            TO gtst_app_user;

        GRANT EXECUTE ON FUNCTION public.save_versioned_exam_answer(UUID, UUID, UUID, UUID, TEXT, BIGINT, TEXT, TEXT, BOOLEAN, BOOLEAN)
            TO gtst_app_user;

        DROP POLICY IF EXISTS rds_app_user_all ON public.gtst_student_allocations;
        CREATE POLICY rds_app_user_all ON public.gtst_student_allocations FOR ALL TO gtst_app_user USING (true) WITH CHECK (true);

        DROP POLICY IF EXISTS rds_app_user_all ON public.gtst_answer_journal;
        CREATE POLICY rds_app_user_all ON public.gtst_answer_journal FOR ALL TO gtst_app_user USING (true) WITH CHECK (true);

        DROP POLICY IF EXISTS rds_app_user_all ON public.gtst_shard_audit_logs;
        CREATE POLICY rds_app_user_all ON public.gtst_shard_audit_logs FOR ALL TO gtst_app_user USING (true) WITH CHECK (true);
    END IF;
END $$;

COMMIT;
