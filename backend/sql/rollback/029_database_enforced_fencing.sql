-- ============================================================================
-- Rollback Migration 029: Database-Enforced Writer Fencing
-- ============================================================================

DROP TRIGGER IF EXISTS trg_fence_exam_answers ON public.exam_answers;
DROP TRIGGER IF EXISTS trg_fence_exam_sessions ON public.exam_sessions;
DROP TRIGGER IF EXISTS trg_fence_device_leases ON public.student_device_leases;
DROP TRIGGER IF EXISTS trg_fence_proctoring_violations ON public.proctoring_violations;

DROP FUNCTION IF EXISTS public.enforce_writer_fence();
DROP TABLE IF EXISTS public.database_writer_fence CASCADE;

