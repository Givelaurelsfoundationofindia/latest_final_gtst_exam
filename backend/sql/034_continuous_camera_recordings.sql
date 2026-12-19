-- =====================================================================
-- 034 — Continuous Camera-Only Exam Recording System (Supabase Storage)
--
-- Purely additive, idempotent migration. Does NOT alter or delete any
-- existing exam tables, timers, answers, sessions, or live invigilation
-- tables.
--
-- Entities:
--   * public.exam_recordings      — One recording session per exam attempt
--   * public.recording_segments   — Independently playable 60s video segments
--   * public.recording_events     — Server-timestamped audit & lifecycle events
--   * storage.buckets             — Private bucket: gtst-exam-recordings
--
-- Security:
--   * Row Level Security enabled on all 3 tables with ZERO policies for
--     anon or authenticated roles (backend service_role only).
--   * Storage bucket is private (public = false) with 15 MB per-segment
--     size cap and strict video MIME allowlist.
-- =====================================================================

begin;

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------
-- 1. exam_recordings
-- ---------------------------------------------------------------------
create table if not exists public.exam_recordings (
    id                      uuid primary key default gen_random_uuid(),
    exam_id                 uuid not null references public.exams(id) on delete cascade,
    student_id              uuid not null references public.exam_candidates(id) on delete cascade,
    attempt_id              uuid references public.exam_sessions(id) on delete set null,
    recording_session_id    uuid not null unique default gen_random_uuid(),
    status                  text not null default 'initializing'
                                check (status in (
                                    'initializing',
                                    'recording',
                                    'uploading',
                                    'interrupted',
                                    'recovery_pending',
                                    'completed',
                                    'incomplete',
                                    'failed'
                                )),
    consent_acknowledged    boolean not null default false,
    consent_acknowledged_at timestamptz,
    mime_type               text,
    segment_duration_seconds integer not null default 60 check (segment_duration_seconds between 10 and 300),
    recording_started_at    timestamptz not null default now(),
    recording_ended_at      timestamptz,
    expected_segments       integer not null default 0 check (expected_segments >= 0),
    uploaded_segments       integer not null default 0 check (uploaded_segments >= 0),
    missing_segments        integer[] not null default '{}'::integer[],
    total_bytes             bigint not null default 0 check (total_bytes >= 0),
    last_heartbeat_at       timestamptz,
    retention_expires_at    timestamptz,
    last_error              text,
    created_at              timestamptz not null default now(),
    updated_at              timestamptz not null default now(),
    unique (exam_id, student_id, attempt_id)
);

create index if not exists idx_exam_recordings_exam_status
    on public.exam_recordings(exam_id, status, updated_at desc);

create index if not exists idx_exam_recordings_student
    on public.exam_recordings(student_id, created_at desc);

create index if not exists idx_exam_recordings_attempt
    on public.exam_recordings(attempt_id)
    where attempt_id is not null;

create index if not exists idx_exam_recordings_active_heartbeat
    on public.exam_recordings(status, last_heartbeat_at desc)
    where status in ('initializing', 'recording', 'uploading', 'interrupted', 'recovery_pending');

-- ---------------------------------------------------------------------
-- 2. recording_segments
-- ---------------------------------------------------------------------
create table if not exists public.recording_segments (
    id                   uuid primary key default gen_random_uuid(),
    recording_session_id uuid not null references public.exam_recordings(recording_session_id) on delete cascade,
    student_id           uuid not null references public.exam_candidates(id) on delete cascade,
    segment_number       integer not null check (segment_number >= 1),
    storage_path         text not null unique,
    file_size_bytes      bigint not null default 0 check (file_size_bytes >= 0),
    duration_seconds     integer check (duration_seconds is null or duration_seconds >= 0),
    mime_type            text not null,
    checksum             text,
    upload_status        text not null default 'url_issued'
                             check (upload_status in ('url_issued', 'uploading', 'verified', 'failed')),
    verified_at          timestamptz,
    created_at           timestamptz not null default now(),
    updated_at           timestamptz not null default now(),
    unique (recording_session_id, segment_number)
);

create index if not exists idx_recording_segments_session_num
    on public.recording_segments(recording_session_id, segment_number asc);

create index if not exists idx_recording_segments_student
    on public.recording_segments(student_id, created_at desc);

create index if not exists idx_recording_segments_status
    on public.recording_segments(recording_session_id, upload_status);

-- ---------------------------------------------------------------------
-- 3. recording_events
-- ---------------------------------------------------------------------
create table if not exists public.recording_events (
    id                   uuid primary key default gen_random_uuid(),
    recording_session_id uuid not null references public.exam_recordings(recording_session_id) on delete cascade,
    student_id           uuid not null references public.exam_candidates(id) on delete cascade,
    event_type           text not null,
    event_timestamp      timestamptz not null default now(),
    event_metadata       jsonb,
    created_at           timestamptz not null default now()
);

create index if not exists idx_recording_events_session_ts
    on public.recording_events(recording_session_id, event_timestamp desc);

create index if not exists idx_recording_events_student
    on public.recording_events(student_id, event_timestamp desc);

-- ---------------------------------------------------------------------
-- 4. Row Level Security & Least-Privilege Grants
-- ---------------------------------------------------------------------
alter table public.exam_recordings enable row level security;
alter table public.recording_segments enable row level security;
alter table public.recording_events enable row level security;

revoke all on
    public.exam_recordings,
    public.recording_segments,
    public.recording_events
from anon, authenticated;

grant all on
    public.exam_recordings,
    public.recording_segments,
    public.recording_events
to service_role;

do $$
begin
    if exists (select 1 from pg_roles where rolname = 'gtst_app_user') then
        grant select, insert, update, delete on
            public.exam_recordings,
            public.recording_segments,
            public.recording_events
        to gtst_app_user;
    end if;
end $$;

-- ---------------------------------------------------------------------
-- 5. Private Supabase Storage Bucket: gtst-exam-recordings
-- ---------------------------------------------------------------------
do $$
begin
    if exists (
        select 1 from information_schema.tables
        where table_schema = 'storage' and table_name = 'buckets'
    ) then
        insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
        values (
            'gtst-exam-recordings',
            'gtst-exam-recordings',
            false,
            15728640, -- 15 MB per 60-second video segment
            array['video/webm', 'video/mp4', 'video/x-matroska']
        )
        on conflict (id) do update set
            public = false,
            file_size_limit = 15728640,
            allowed_mime_types = array['video/webm', 'video/mp4', 'video/x-matroska'];
    end if;
end $$;

commit;
