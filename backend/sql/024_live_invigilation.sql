-- =====================================================================
-- 024 — Live Invigilation & Student Communication Schema
--
-- Purely additive migration for the dedicated Exam Supabase project.
-- Creates 7 isolated tables for LiveKit room partitioning, live video
-- session state, camera/mic permissions, admin-initiated text chat,
-- admin-initiated two-way audio calls, real-time invigilation events,
-- and admin intervention audit actions.
--
-- Integrity & Security:
--   * Never alters existing exam_sessions, exam_answers, or scoring.
--   * Foreign keys to exam_sessions use ON DELETE SET NULL so existing
--     admin_reset_exam_attempts (022) continues working cleanly; foreign
--     keys to exams use ON DELETE CASCADE so admin_delete_exam_completely
--     (023) removes exam-scoped invigilation records cleanly.
--   * RLS is enabled on every table with ZERO policies for anon and
--     authenticated roles (service_role backend-only access).
-- =====================================================================

begin;

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------
-- 1. live_proctoring_rooms — exam/class/slot/shard LiveKit room registry
-- ---------------------------------------------------------------------
create table if not exists public.live_proctoring_rooms (
    id                uuid primary key default gen_random_uuid(),
    room_name         text not null unique,
    exam_id           uuid not null references public.exams(id) on delete cascade,
    class_key         text not null,
    class_name        text not null,
    normalized_class  integer,
    slot_key          text not null default 'DEFAULT',
    slot_label        text not null default 'Default Slot',
    shard_index       integer not null default 0 check (shard_index >= 0),
    max_participants  integer not null default 50 check (max_participants > 0),
    status            text not null default 'ACTIVE' check (status in ('ACTIVE', 'CLOSED')),
    created_at        timestamptz not null default now(),
    closed_at         timestamptz,
    unique (exam_id, class_key, slot_key, shard_index)
);

create index if not exists idx_live_proctoring_rooms_lookup
    on public.live_proctoring_rooms(exam_id, status, slot_key);

-- ---------------------------------------------------------------------
-- 2. live_proctoring_sessions — one video invigilation session per
--    (candidate, exam), optionally linked to exam_sessions(id)
-- ---------------------------------------------------------------------
create table if not exists public.live_proctoring_sessions (
    id                    uuid primary key default gen_random_uuid(),
    candidate_id          uuid not null references public.exam_candidates(id) on delete cascade,
    exam_id               uuid not null references public.exams(id) on delete cascade,
    exam_session_id       uuid references public.exam_sessions(id) on delete set null,
    room_id               uuid not null references public.live_proctoring_rooms(id) on delete cascade,
    livekit_identity      text not null,
    slot_key              text not null default 'DEFAULT',
    slot_label            text not null default 'Default Slot',
    connection_status     text not null default 'DISCONNECTED'
                              check (connection_status in ('DISCONNECTED', 'CONNECTING', 'CONNECTED', 'RECONNECTING', 'FAILED')),
    camera_status         text not null default 'UNKNOWN'
                              check (camera_status in ('UNKNOWN', 'ACTIVE', 'DISABLED', 'DENIED', 'ERROR')),
    mic_permission_status text not null default 'PROMPT'
                              check (mic_permission_status in ('PROMPT', 'GRANTED', 'DENIED')),
    last_heartbeat_at     timestamptz,
    started_at            timestamptz,
    ended_at              timestamptz,
    created_at            timestamptz not null default now(),
    updated_at            timestamptz not null default now(),
    unique (candidate_id, exam_id)
);

create index if not exists idx_live_proctoring_sessions_exam_status
    on public.live_proctoring_sessions(exam_id, connection_status);
create index if not exists idx_live_proctoring_sessions_room
    on public.live_proctoring_sessions(room_id);
create index if not exists idx_live_proctoring_sessions_exam_session
    on public.live_proctoring_sessions(exam_session_id)
    where exam_session_id is not null;

-- ---------------------------------------------------------------------
-- 3. live_proctoring_permissions — explicit student camera/mic &
--    privacy notice consent tracking
-- ---------------------------------------------------------------------
create table if not exists public.live_proctoring_permissions (
    id                      uuid primary key default gen_random_uuid(),
    candidate_id            uuid not null references public.exam_candidates(id) on delete cascade,
    exam_id                 uuid not null references public.exams(id) on delete cascade,
    camera_permission       text not null default 'PROMPT' check (camera_permission in ('PROMPT', 'GRANTED', 'DENIED')),
    microphone_permission   text not null default 'PROMPT' check (microphone_permission in ('PROMPT', 'GRANTED', 'DENIED')),
    privacy_notice_accepted boolean not null default false,
    privacy_notice_version  text,
    consent_at              timestamptz,
    created_at              timestamptz not null default now(),
    updated_at              timestamptz not null default now(),
    unique (candidate_id, exam_id)
);

-- ---------------------------------------------------------------------
-- 4. live_proctoring_messages — admin-initiated two-way text messages
-- ---------------------------------------------------------------------
create table if not exists public.live_proctoring_messages (
    id                uuid primary key default gen_random_uuid(),
    conversation_id   uuid not null,
    exam_id           uuid not null references public.exams(id) on delete cascade,
    candidate_id      uuid not null references public.exam_candidates(id) on delete cascade,
    admin_id          uuid references public.admin_users(id) on delete set null,
    sender_role       text not null check (sender_role in ('ADMIN', 'STUDENT')),
    message_text      text not null check (char_length(message_text) between 1 and 1000),
    delivery_status   text not null default 'SENT' check (delivery_status in ('SENT', 'DELIVERED', 'READ')),
    client_message_id uuid,
    created_at        timestamptz not null default now(),
    delivered_at      timestamptz,
    read_at           timestamptz
);

create index if not exists idx_live_proctoring_messages_thread
    on public.live_proctoring_messages(exam_id, candidate_id, created_at desc);
create index if not exists idx_live_proctoring_messages_conv
    on public.live_proctoring_messages(conversation_id, created_at asc);
create unique index if not exists idx_live_proctoring_messages_dedupe
    on public.live_proctoring_messages(candidate_id, client_message_id)
    where client_message_id is not null;

-- ---------------------------------------------------------------------
-- 5. live_proctoring_calls — admin-initiated private 1-to-1 audio calls
-- ---------------------------------------------------------------------
create table if not exists public.live_proctoring_calls (
    id               uuid primary key default gen_random_uuid(),
    exam_id          uuid not null references public.exams(id) on delete cascade,
    candidate_id     uuid not null references public.exam_candidates(id) on delete cascade,
    admin_id         uuid references public.admin_users(id) on delete set null,
    exam_session_id  uuid references public.exam_sessions(id) on delete set null,
    audio_room_name  text not null unique,
    call_status      text not null default 'REQUESTED'
                         check (call_status in ('REQUESTED', 'ACCEPTED', 'DECLINED', 'ACTIVE', 'ENDED', 'MISSED', 'CANCELLED')),
    ended_by         text check (ended_by in ('ADMIN', 'STUDENT', 'SYSTEM')),
    requested_at     timestamptz not null default now(),
    accepted_at      timestamptz,
    ended_at         timestamptz,
    duration_seconds integer check (duration_seconds is null or duration_seconds >= 0),
    created_at       timestamptz not null default now()
);

create unique index if not exists live_proctoring_calls_one_open_per_candidate
    on public.live_proctoring_calls(candidate_id)
    where call_status in ('REQUESTED', 'ACCEPTED', 'ACTIVE');
create index if not exists idx_live_proctoring_calls_exam_status
    on public.live_proctoring_calls(exam_id, call_status);
create index if not exists idx_live_proctoring_calls_candidate
    on public.live_proctoring_calls(candidate_id, requested_at desc);

-- ---------------------------------------------------------------------
-- 6. live_proctoring_events — connection/media/communication lifecycle log
-- ---------------------------------------------------------------------
create table if not exists public.live_proctoring_events (
    id              uuid primary key default gen_random_uuid(),
    exam_id         uuid not null references public.exams(id) on delete cascade,
    candidate_id    uuid not null references public.exam_candidates(id) on delete cascade,
    exam_session_id uuid references public.exam_sessions(id) on delete set null,
    live_session_id uuid references public.live_proctoring_sessions(id) on delete set null,
    event_type      text not null check (event_type in (
                        'VIDEO_CONNECTED', 'VIDEO_DISCONNECTED',
                        'CAMERA_ENABLED', 'CAMERA_DISABLED', 'VIDEO_RECONNECTED',
                        'ADMIN_JOINED_ROOM', 'ADMIN_VIEWED_STUDENT',
                        'ADMIN_SENT_MESSAGE', 'STUDENT_REPLIED',
                        'AUDIO_REQUESTED', 'AUDIO_ACCEPTED', 'AUDIO_DECLINED', 'AUDIO_ENDED'
                    )),
    actor_role      text not null check (actor_role in ('STUDENT', 'ADMIN', 'SYSTEM')),
    actor_id        uuid,
    details         jsonb,
    dedupe_key      text,
    created_at      timestamptz not null default now()
);

create unique index if not exists idx_live_proctoring_events_dedupe
    on public.live_proctoring_events(live_session_id, dedupe_key)
    where live_session_id is not null and dedupe_key is not null;
create index if not exists idx_live_proctoring_events_candidate
    on public.live_proctoring_events(exam_id, candidate_id, created_at desc);
create index if not exists idx_live_proctoring_events_created
    on public.live_proctoring_events(created_at desc);

-- ---------------------------------------------------------------------
-- 7. live_proctoring_admin_actions — explicit admin intervention audit trail
-- ---------------------------------------------------------------------
create table if not exists public.live_proctoring_admin_actions (
    id           uuid primary key default gen_random_uuid(),
    admin_id     uuid not null references public.admin_users(id) on delete cascade,
    candidate_id uuid references public.exam_candidates(id) on delete cascade,
    exam_id      uuid references public.exams(id) on delete cascade,
    action_type  text not null,
    reason       text,
    metadata     jsonb,
    created_at   timestamptz not null default now()
);

create index if not exists idx_live_proctoring_admin_actions_admin
    on public.live_proctoring_admin_actions(admin_id, created_at desc);
create index if not exists idx_live_proctoring_admin_actions_candidate
    on public.live_proctoring_admin_actions(candidate_id, created_at desc);
create index if not exists idx_live_proctoring_admin_actions_exam
    on public.live_proctoring_admin_actions(exam_id, created_at desc);

-- ---------------------------------------------------------------------
-- Row Level Security — defense-in-depth default-deny (service_role only)
-- ---------------------------------------------------------------------
alter table public.live_proctoring_rooms enable row level security;
alter table public.live_proctoring_sessions enable row level security;
alter table public.live_proctoring_permissions enable row level security;
alter table public.live_proctoring_messages enable row level security;
alter table public.live_proctoring_calls enable row level security;
alter table public.live_proctoring_events enable row level security;
alter table public.live_proctoring_admin_actions enable row level security;

revoke all on
    public.live_proctoring_rooms,
    public.live_proctoring_sessions,
    public.live_proctoring_permissions,
    public.live_proctoring_messages,
    public.live_proctoring_calls,
    public.live_proctoring_events,
    public.live_proctoring_admin_actions
from anon, authenticated;

grant all on
    public.live_proctoring_rooms,
    public.live_proctoring_sessions,
    public.live_proctoring_permissions,
    public.live_proctoring_messages,
    public.live_proctoring_calls,
    public.live_proctoring_events,
    public.live_proctoring_admin_actions
to service_role;

commit;

