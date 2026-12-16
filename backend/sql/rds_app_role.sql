-- ============================================================================
-- GTST+ Stage 6: Least-Privilege Application Database Role for AWS RDS
-- Target Database: gtst_plus_snapshot
-- Run ONLY by RDS master user during controlled Stage 6 provisioning.
-- Replace CHANGE_ME_BEFORE_EXECUTION with a generated >= 32-char secret before running.
-- ============================================================================

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gtst_app_user') THEN
        CREATE ROLE gtst_app_user WITH
            LOGIN
            NOSUPERUSER
            NOCREATEDB
            NOCREATEROLE
            NOINHERIT
            NOREPLICATION
            CONNECTION LIMIT 60
            PASSWORD 'CHANGE_ME_BEFORE_EXECUTION';
    ELSE
        ALTER ROLE gtst_app_user WITH
            LOGIN
            NOSUPERUSER
            NOCREATEDB
            NOCREATEROLE
            NOINHERIT
            NOREPLICATION
            CONNECTION LIMIT 60
            PASSWORD 'CHANGE_ME_BEFORE_EXECUTION';
    END IF;
END $$;

REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO gtst_app_user;

-- Explicit table DML grants only (no TRUNCATE, TRIGGER, REFERENCES, or DDL ownership)
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
    public.admin_audit_logs,
    public.admin_users,
    public.classes,
    public.exam_answers,
    public.exam_attempt_questions,
    public.exam_branding,
    public.exam_candidates,
    public.exam_events,
    public.exam_preflight,
    public.exam_question_states,
    public.exam_rules,
    public.exam_sessions,
    public.exam_settings,
    public.exams,
    public.live_proctoring_admin_actions,
    public.live_proctoring_calls,
    public.live_proctoring_events,
    public.live_proctoring_messages,
    public.live_proctoring_permissions,
    public.live_proctoring_rooms,
    public.live_proctoring_sessions,
    public.mock_videos,
    public.proctoring_actions,
    public.proctoring_alerts,
    public.proctoring_evidence,
    public.proctoring_policies,
    public.proctoring_screen_share_sessions,
    public.questions,
    public.student_login_sessions,
    public.student_presence,
    public.subjects,
    public.system_check_screenshots
TO gtst_app_user;

-- Explicit EXECUTE grants on the 18 application functions
GRANT EXECUTE ON FUNCTION
    public.acquire_student_login_session(uuid, uuid, timestamptz),
    public.admin_delete_exam_completely(uuid),
    public.admin_exam_attempt_progress(uuid[]),
    public.admin_force_submit_exam_session(uuid, uuid, text),
    public.admin_monitoring_event_summary(uuid[]),
    public.admin_pause_exam_session(uuid, uuid, text),
    public.admin_release_student_login_session(uuid),
    public.admin_reset_exam_attempts(uuid),
    public.admin_resume_exam_session(uuid, uuid, text),
    public.admin_terminate_exam_session(uuid, uuid, text),
    public.assert_exam_login_session(uuid, uuid),
    public.block_exam_attempt(uuid, uuid, uuid, integer),
    public.expire_exam_attempts(uuid),
    public.finalize_exam_attempt(uuid),
    public.guard_exam_session_status(),
    public.init_exam_attempt(uuid, uuid, uuid),
    public.record_exam_event(uuid, uuid, uuid, uuid, text, text, timestamptz, boolean),
    public.release_student_login_session(uuid, uuid),
    public.save_exam_answer(uuid, uuid, uuid, uuid, text, boolean),
    public.start_exam_attempt(uuid, uuid, uuid, uuid, integer),
    public.submit_exam_attempt(uuid, uuid, uuid),
    public.touch_student_login_session(uuid, uuid, timestamptz)
TO gtst_app_user;

-- Explicit RLS policies for gtst_app_user across all 20 RLS-enabled tables
-- (keeps RLS enabled and blocks anon/authenticated/PUBLIC while allowing the backend app role)
DO $$
DECLARE
    tbl text;
    tables text[] := ARRAY[
        'admin_audit_logs',
        'admin_users',
        'classes',
        'exam_answers',
        'exam_attempt_questions',
        'exam_branding',
        'exam_candidates',
        'exam_events',
        'exam_preflight',
        'exam_question_states',
        'exam_rules',
        'exam_sessions',
        'exam_settings',
        'exams',
        'live_proctoring_admin_actions',
        'live_proctoring_calls',
        'live_proctoring_events',
        'live_proctoring_messages',
        'live_proctoring_permissions',
        'live_proctoring_rooms',
        'live_proctoring_sessions',
        'mock_videos',
        'proctoring_actions',
        'proctoring_alerts',
        'proctoring_evidence',
        'proctoring_policies',
        'proctoring_screen_share_sessions',
        'questions',
        'student_login_sessions',
        'student_presence',
        'subjects',
        'system_check_screenshots'
    ];
BEGIN
    FOREACH tbl IN ARRAY tables LOOP
        EXECUTE format('DROP POLICY IF EXISTS rds_app_user_all ON public.%I', tbl);
        EXECUTE format('CREATE POLICY rds_app_user_all ON public.%I FOR ALL TO gtst_app_user USING (true) WITH CHECK (true)', tbl);
    END LOOP;
END $$;

