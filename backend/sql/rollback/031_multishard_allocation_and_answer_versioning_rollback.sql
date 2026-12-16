-- ============================================================================
-- Rollback Migration 031: Multi-Shard Allocation & Answer Versioning
-- Only execute during an approved rollback when no active exams are running.
-- ============================================================================
BEGIN;

DROP FUNCTION IF EXISTS public.save_versioned_exam_answer(UUID, UUID, UUID, UUID, TEXT, BIGINT, TEXT, TEXT, BOOLEAN, BOOLEAN);
DROP TABLE IF EXISTS public.gtst_shard_audit_logs;
DROP TABLE IF EXISTS public.gtst_answer_journal;
DROP TABLE IF EXISTS public.gtst_student_allocations;

DROP INDEX IF EXISTS public.idx_exam_answers_session_event_unique;
DROP INDEX IF EXISTS public.idx_exam_answers_candidate_session;
DROP INDEX IF EXISTS public.idx_exam_sessions_shard_id;

ALTER TABLE public.exam_answers
    DROP COLUMN IF EXISTS shard_id,
    DROP COLUMN IF EXISTS event_id,
    DROP COLUMN IF EXISTS answer_version,
    DROP COLUMN IF EXISTS candidate_id,
    DROP COLUMN IF EXISTS updated_at;

ALTER TABLE public.exam_sessions
    DROP COLUMN IF EXISTS backend_id,
    DROP COLUMN IF EXISTS shard_id;

COMMIT;
