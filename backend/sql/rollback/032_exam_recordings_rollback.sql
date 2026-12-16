-- =====================================================================
-- Rollback Migration 032: Independent Exam Recording & Durable Archive
-- =====================================================================
begin;

drop table if exists public.recording_audit_logs;
drop table if exists public.recording_upload_jobs;
drop table if exists public.exam_recording_segments;
drop table if exists public.exam_recording_tracks;
drop table if exists public.exam_recording_sessions;

commit;
