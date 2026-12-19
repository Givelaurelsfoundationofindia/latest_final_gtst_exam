-- =====================================================================
-- Rollback 034 — Continuous Camera-Only Exam Recording System
--
-- Safely removes the 3 tables added in 034_continuous_camera_recordings.sql.
-- Does NOT delete the storage bucket automatically so recorded media files
-- are never silently destroyed; empty and remove the bucket explicitly in
-- Supabase Storage only after exporting/archiving any required footage.
-- =====================================================================

begin;

drop table if exists public.recording_events cascade;
drop table if exists public.recording_segments cascade;
drop table if exists public.exam_recordings cascade;

commit;
