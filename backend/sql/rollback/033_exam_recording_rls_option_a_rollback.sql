-- =====================================================================
-- Rollback Migration 033: Revert Option A Recording Policies & Grants
-- Restores the pre-033 state of migration 032 (default-deny RLS with
-- zero policies on all 5 recording tables) without dropping data.
-- =====================================================================

begin;

-- 1. Drop RLS policies introduced by 033
drop policy if exists rec_sessions_student_select on public.exam_recording_sessions;
drop policy if exists rec_sessions_admin_select on public.exam_recording_sessions;
drop policy if exists rec_sessions_admin_update on public.exam_recording_sessions;
drop policy if exists rec_sessions_worker_select on public.exam_recording_sessions;
drop policy if exists rec_sessions_worker_insert on public.exam_recording_sessions;
drop policy if exists rec_sessions_worker_update on public.exam_recording_sessions;
drop policy if exists rec_sessions_recovery_select on public.exam_recording_sessions;
drop policy if exists rec_sessions_recovery_update on public.exam_recording_sessions;

drop policy if exists rec_tracks_student_select on public.exam_recording_tracks;
drop policy if exists rec_tracks_admin_select on public.exam_recording_tracks;
drop policy if exists rec_tracks_worker_select on public.exam_recording_tracks;
drop policy if exists rec_tracks_worker_insert on public.exam_recording_tracks;
drop policy if exists rec_tracks_worker_update on public.exam_recording_tracks;

drop policy if exists rec_segments_student_select on public.exam_recording_segments;
drop policy if exists rec_segments_admin_select on public.exam_recording_segments;
drop policy if exists rec_segments_admin_update on public.exam_recording_segments;
drop policy if exists rec_segments_worker_select on public.exam_recording_segments;
drop policy if exists rec_segments_worker_insert on public.exam_recording_segments;
drop policy if exists rec_segments_worker_update on public.exam_recording_segments;
drop policy if exists rec_segments_recovery_select on public.exam_recording_segments;
drop policy if exists rec_segments_recovery_update on public.exam_recording_segments;

drop policy if exists rec_jobs_admin_select on public.recording_upload_jobs;
drop policy if exists rec_jobs_admin_update on public.recording_upload_jobs;
drop policy if exists rec_jobs_worker_select on public.recording_upload_jobs;
drop policy if exists rec_jobs_worker_insert on public.recording_upload_jobs;
drop policy if exists rec_jobs_worker_update on public.recording_upload_jobs;
drop policy if exists rec_jobs_recovery_select on public.recording_upload_jobs;
drop policy if exists rec_jobs_recovery_update on public.recording_upload_jobs;

drop policy if exists rec_audit_admin_select on public.recording_audit_logs;
drop policy if exists rec_audit_admin_insert on public.recording_audit_logs;
drop policy if exists rec_audit_worker_insert on public.recording_audit_logs;
drop policy if exists rec_audit_recovery_insert on public.recording_audit_logs;

-- 2. Revoke grants assigned by 033 (keep roles if referenced by external IAM/secret config;
--    gtst_recording_service privileges removed cleanly)
do $$
begin
    if exists (select 1 from pg_roles where rolname = 'gtst_recording_service') then
        revoke all on
            public.exam_recording_sessions,
            public.exam_recording_tracks,
            public.exam_recording_segments,
            public.recording_upload_jobs,
            public.recording_audit_logs,
            public.exams,
            public.exam_candidates,
            public.exam_sessions,
            public.live_proctoring_sessions
        from gtst_recording_service;
        revoke usage on schema public from gtst_recording_service;
    end if;

    if exists (select 1 from pg_roles where rolname = 'gtst_app_user') then
        revoke all on
            public.exam_recording_sessions,
            public.exam_recording_tracks,
            public.exam_recording_segments,
            public.recording_upload_jobs,
            public.recording_audit_logs
        from gtst_app_user;
        execute 'grant select, insert, update, delete on table public.exam_recording_sessions, public.exam_recording_tracks, public.exam_recording_segments, public.recording_upload_jobs, public.recording_audit_logs to gtst_app_user';
    end if;
end $$;

-- 3. Drop helper functions and RLS-only indexes
drop function if exists public.gtst_worker_holds_segment_job(uuid, text);
drop function if exists public.gtst_worker_holds_recording_job(uuid, text);
drop function if exists public.gtst_worker_owns_recording_session(uuid, uuid, uuid, text);
drop function if exists public.gtst_segment_matches(uuid, uuid, uuid, uuid);
drop function if exists public.gtst_track_belongs_to_recording(uuid, uuid, uuid);
drop function if exists public.gtst_recording_session_matches(uuid, uuid, uuid);
drop function if exists public.gtst_is_verified_admin();
drop function if exists public.gtst_setting_uuid(text);
drop function if exists public.gtst_setting_text(text);

drop index if exists public.idx_rec_upload_jobs_segment_worker;
drop index if exists public.idx_rec_upload_jobs_worker_lock;
drop index if exists public.idx_exam_rec_tracks_ownership;
drop index if exists public.idx_exam_rec_sessions_ownership;

commit;
