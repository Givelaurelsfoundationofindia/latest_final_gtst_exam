-- =====================================================================
-- 032 — Independent Exam Recording & Durable Archive Schema
--
-- Purely additive migration creating the 5 recording metadata & queue
-- tables without altering existing exam attempt, answer, or timer tables.
--
-- Integrity & Security:
--   * Foreign keys to exams use ON DELETE CASCADE so existing exam
--     cleanup continues cleanly; foreign keys to exam_sessions use
--     ON DELETE SET NULL so reset_exam_attempts (022) never breaks.
--   * Row Level Security enabled on every table with ZERO policies for
--     anon or authenticated roles (service_role / backend worker only).
-- =====================================================================

begin;

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------
-- 1. exam_recording_sessions — independent subscriber recording per student/exam
-- ---------------------------------------------------------------------
create table if not exists public.exam_recording_sessions (
    id                       uuid primary key default gen_random_uuid(),
    exam_id                  uuid not null references public.exams(id) on delete cascade,
    exam_session_id          uuid references public.exam_sessions(id) on delete set null,
    live_session_id          uuid references public.live_proctoring_sessions(id) on delete set null,
    candidate_id             uuid not null references public.exam_candidates(id) on delete cascade,
    student_registration_id  text,
    worker_id                text not null,
    recorder_sfu_session_id  text,
    student_sfu_session_id   text,
    shard_id                 text,
    status                   text not null default 'INITIALIZING'
                                 check (status in ('INITIALIZING', 'RECORDING', 'RECONNECTING', 'PAUSED', 'COMPLETED', 'FAILED')),
    camera_status            text not null default 'IDLE'
                                 check (camera_status in ('IDLE', 'RECORDING', 'STOPPED', 'FAILED')),
    screen_status            text not null default 'IDLE'
                                 check (screen_status in ('IDLE', 'RECORDING', 'STOPPED', 'FAILED')),
    mic_captured             boolean not null default false,
    total_duration_ms        bigint not null default 0 check (total_duration_ms >= 0),
    total_segments           integer not null default 0 check (total_segments >= 0),
    archived_segments        integer not null default 0 check (archived_segments >= 0),
    pending_segments         integer not null default 0 check (pending_segments >= 0),
    failed_segments          integer not null default 0 check (failed_segments >= 0),
    gap_count                integer not null default 0 check (gap_count >= 0),
    total_bytes              bigint not null default 0 check (total_bytes >= 0),
    last_error               text,
    started_at               timestamptz not null default now(),
    last_heartbeat_at        timestamptz,
    ended_at                 timestamptz,
    created_at               timestamptz not null default now(),
    updated_at               timestamptz not null default now(),
    unique (exam_id, candidate_id)
);

create index if not exists idx_exam_rec_sessions_exam_status
    on public.exam_recording_sessions(exam_id, status, started_at desc);
create index if not exists idx_exam_rec_sessions_candidate
    on public.exam_recording_sessions(candidate_id, created_at desc);
create index if not exists idx_exam_rec_sessions_exam_session
    on public.exam_recording_sessions(exam_session_id)
    where exam_session_id is not null;

-- ---------------------------------------------------------------------
-- 2. exam_recording_tracks — subscribed Cloudflare SFU tracks per recording
-- ---------------------------------------------------------------------
create table if not exists public.exam_recording_tracks (
    id                    uuid primary key default gen_random_uuid(),
    recording_id          uuid not null references public.exam_recording_sessions(id) on delete cascade,
    exam_id               uuid not null references public.exams(id) on delete cascade,
    candidate_id          uuid not null references public.exam_candidates(id) on delete cascade,
    exam_session_id       uuid references public.exam_sessions(id) on delete set null,
    track_type            text not null check (track_type in ('camera', 'screen', 'microphone')),
    sfu_track_name        text not null,
    publisher_session_id  text not null,
    subscriber_session_id text,
    subscriber_mid        text,
    codec                 text,
    mime_type             text default 'video/webm',
    width                 integer,
    height                integer,
    sample_rate           integer,
    status                text not null default 'SUBSCRIBING'
                              check (status in ('SUBSCRIBING', 'ACTIVE', 'REPLACED', 'ENDED', 'FAILED')),
    started_at            timestamptz not null default now(),
    ended_at              timestamptz,
    replacement_reason    text,
    created_at            timestamptz not null default now(),
    updated_at            timestamptz not null default now()
);

create index if not exists idx_exam_rec_tracks_recording
    on public.exam_recording_tracks(recording_id, track_type, status);

-- ---------------------------------------------------------------------
-- 3. exam_recording_segments — segmented 60-120s media units + crypto/storage refs
-- ---------------------------------------------------------------------
create table if not exists public.exam_recording_segments (
    id                        uuid primary key default gen_random_uuid(),
    recording_id              uuid not null references public.exam_recording_sessions(id) on delete cascade,
    track_record_id           uuid references public.exam_recording_tracks(id) on delete set null,
    exam_id                   uuid not null references public.exams(id) on delete cascade,
    exam_session_id           uuid references public.exam_sessions(id) on delete set null,
    candidate_id              uuid not null references public.exam_candidates(id) on delete cascade,
    track_type                text not null check (track_type in ('camera', 'screen')),
    segment_sequence          integer not null check (segment_sequence >= 1),
    started_at                timestamptz not null,
    ended_at                  timestamptz,
    duration_ms               integer not null default 0 check (duration_ms >= 0),
    codec_info                jsonb,
    file_size_bytes           bigint not null default 0 check (file_size_bytes >= 0),
    encrypted_size_bytes      bigint not null default 0 check (encrypted_size_bytes >= 0),
    sha256_checksum           text,
    encrypted_sha256_checksum text,
    encryption_algorithm      text not null default 'AES-256-GCM',
    kms_key_id                text,
    wrapped_data_key          text,
    iv_b64                    text,
    auth_tag_b64              text,
    s3_staging_key            text,
    s3_staging_bucket         text,
    s3_staged_at              timestamptz,
    s3_deleted_at             timestamptz,
    pikpak_remote_path        text,
    pikpak_verified_at        timestamptz,
    upload_status             text not null default 'PENDING'
                                  check (upload_status in (
                                      'PENDING', 'STAGED', 'UPLOADING', 'VERIFYING',
                                      'ARCHIVED', 'RETRY_WAIT', 'FAILED', 'REQUIRES_REVIEW'
                                  )),
    retry_count               integer not null default 0 check (retry_count >= 0),
    last_error                text,
    retention_until           timestamptz,
    deleted_at                timestamptz,
    created_at                timestamptz not null default now(),
    updated_at                timestamptz not null default now(),
    unique (recording_id, track_type, segment_sequence)
);

create index if not exists idx_exam_rec_segments_recording_seq
    on public.exam_recording_segments(recording_id, track_type, segment_sequence asc);
create index if not exists idx_exam_rec_segments_status
    on public.exam_recording_segments(upload_status, created_at asc);

-- ---------------------------------------------------------------------
-- 4. recording_upload_jobs — idempotent durable queue for archive transfer
-- ---------------------------------------------------------------------
create table if not exists public.recording_upload_jobs (
    id                  uuid primary key default gen_random_uuid(),
    recording_id        uuid not null references public.exam_recording_sessions(id) on delete cascade,
    segment_id          uuid not null unique references public.exam_recording_segments(id) on delete cascade,
    candidate_id        uuid not null references public.exam_candidates(id) on delete cascade,
    exam_id             uuid not null references public.exams(id) on delete cascade,
    exam_session_id     uuid references public.exam_sessions(id) on delete set null,
    storage_destination text not null default 'pikpak_webdav',
    idempotency_key     text not null unique,
    status              text not null default 'PENDING'
                            check (status in (
                                'PENDING', 'STAGED', 'UPLOADING', 'VERIFYING',
                                'ARCHIVED', 'RETRY_WAIT', 'FAILED', 'REQUIRES_REVIEW'
                            )),
    retry_count         integer not null default 0 check (retry_count >= 0),
    max_retries         integer not null default 10 check (max_retries > 0),
    last_error          text,
    next_retry_at       timestamptz not null default now(),
    locked_by_worker    text,
    locked_until        timestamptz,
    completed_at        timestamptz,
    created_at          timestamptz not null default now(),
    updated_at          timestamptz not null default now()
);

create index if not exists idx_rec_upload_jobs_poll
    on public.recording_upload_jobs(status, next_retry_at asc);
create index if not exists idx_rec_upload_jobs_recording
    on public.recording_upload_jobs(recording_id, status);

-- ---------------------------------------------------------------------
-- 5. recording_audit_logs — immutable recording & playback access audit
-- ---------------------------------------------------------------------
create table if not exists public.recording_audit_logs (
    id           uuid primary key default gen_random_uuid(),
    recording_id uuid references public.exam_recording_sessions(id) on delete set null,
    segment_id   uuid references public.exam_recording_segments(id) on delete set null,
    exam_id      uuid references public.exams(id) on delete set null,
    candidate_id uuid references public.exam_candidates(id) on delete set null,
    actor_role   text not null check (actor_role in ('SYSTEM', 'WORKER', 'ADMIN', 'STUDENT')),
    actor_id     text,
    action_type  text not null,
    details      jsonb,
    created_at   timestamptz not null default now()
);

create index if not exists idx_rec_audit_logs_recording
    on public.recording_audit_logs(recording_id, created_at desc);
create index if not exists idx_rec_audit_logs_exam
    on public.recording_audit_logs(exam_id, created_at desc);

-- ---------------------------------------------------------------------
-- Row Level Security & Least-Privilege Grants
-- ---------------------------------------------------------------------
alter table public.exam_recording_sessions enable row level security;
alter table public.exam_recording_tracks enable row level security;
alter table public.exam_recording_segments enable row level security;
alter table public.recording_upload_jobs enable row level security;
alter table public.recording_audit_logs enable row level security;

revoke all on
    public.exam_recording_sessions,
    public.exam_recording_tracks,
    public.exam_recording_segments,
    public.recording_upload_jobs,
    public.recording_audit_logs
from anon, authenticated;

grant all on
    public.exam_recording_sessions,
    public.exam_recording_tracks,
    public.exam_recording_segments,
    public.recording_upload_jobs,
    public.recording_audit_logs
to service_role;

do $$
begin
    if exists (select 1 from pg_roles where rolname = 'gtst_app_user') then
        execute 'grant select, insert, update, delete on table public.exam_recording_sessions, public.exam_recording_tracks, public.exam_recording_segments, public.recording_upload_jobs, public.recording_audit_logs to gtst_app_user';
    end if;
end $$;

commit;
