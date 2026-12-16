-- =====================================================================
-- 025 — Live Screen Sharing Integration Schema
--
-- Purely additive upgrade building on 024_live_invigilation.sql:
--   * Extends live_proctoring_sessions with screen-share state, timestamps,
--     interruption counters, connection quality, and sanitized device/browser info.
--   * Extends live_proctoring_permissions with screen_share_permission.
--   * Adds proctoring_screen_share_sessions to audit start/stop intervals,
--     stop reasons, interruptions, permissions, and device metadata.
--   * Expands live_proctoring_events.event_type check constraint for
--     screen-sharing & connection-quality lifecycle events and admin screen views.
--   * Preserves exam_sessions ON DELETE SET NULL and exams ON DELETE CASCADE
--     so 022_admin_reset_exam_attempts and 023_admin_delete_exam_completely
--     continue operating safely. Never stores video binaries.
-- =====================================================================

begin;

alter table public.live_proctoring_sessions
    add column if not exists screen_share_status text not null default 'INACTIVE'
        check (screen_share_status in ('INACTIVE', 'ACTIVE', 'STOPPED', 'DENIED', 'UNAVAILABLE', 'INTERRUPTED', 'ERROR')),
    add column if not exists screen_share_started_at timestamptz,
    add column if not exists screen_share_ended_at timestamptz,
    add column if not exists screen_share_interruptions integer not null default 0 check (screen_share_interruptions >= 0),
    add column if not exists connection_quality text not null default 'UNKNOWN'
        check (connection_quality in ('UNKNOWN', 'EXCELLENT', 'GOOD', 'POOR', 'LOST')),
    add column if not exists device_info jsonb,
    add column if not exists browser_info jsonb;

alter table public.live_proctoring_permissions
    add column if not exists screen_share_permission text not null default 'PROMPT'
        check (screen_share_permission in ('PROMPT', 'GRANTED', 'DENIED', 'UNAVAILABLE'));

-- Expand live_proctoring_events allowed event types while keeping existing types valid.
alter table public.live_proctoring_events
    drop constraint if exists live_proctoring_events_event_type_check;

alter table public.live_proctoring_events
    add constraint live_proctoring_events_event_type_check check (event_type in (
        'VIDEO_CONNECTED', 'VIDEO_DISCONNECTED',
        'CAMERA_ENABLED', 'CAMERA_DISABLED', 'VIDEO_RECONNECTED',
        'ADMIN_JOINED_ROOM', 'ADMIN_VIEWED_STUDENT', 'ADMIN_VIEWED_SCREEN',
        'ADMIN_SENT_MESSAGE', 'STUDENT_REPLIED',
        'AUDIO_REQUESTED', 'AUDIO_ACCEPTED', 'AUDIO_DECLINED', 'AUDIO_ENDED',
        'SCREEN_SHARE_STARTED', 'SCREEN_SHARE_STOPPED', 'SCREEN_SHARE_DENIED',
        'SCREEN_SHARE_UNAVAILABLE', 'SCREEN_SHARE_INTERRUPTED',
        'CONNECTION_QUALITY_DEGRADED'
    ));

create table if not exists public.proctoring_screen_share_sessions (
    id                 uuid primary key default gen_random_uuid(),
    exam_id            uuid not null references public.exams(id) on delete cascade,
    candidate_id       uuid not null references public.exam_candidates(id) on delete cascade,
    exam_session_id    uuid references public.exam_sessions(id) on delete set null,
    live_session_id    uuid references public.live_proctoring_sessions(id) on delete set null,
    permission_status  text not null default 'PROMPT'
                           check (permission_status in ('PROMPT', 'GRANTED', 'DENIED', 'UNAVAILABLE')),
    stream_status      text not null default 'ACTIVE'
                           check (stream_status in ('ACTIVE', 'STOPPED', 'DENIED', 'UNAVAILABLE', 'INTERRUPTED', 'ENDED')),
    started_at         timestamptz not null default now(),
    stopped_at         timestamptz,
    stop_reason        text,
    interruption_count integer not null default 0 check (interruption_count >= 0),
    device_info        jsonb,
    browser_info       jsonb,
    created_at         timestamptz not null default now(),
    updated_at         timestamptz not null default now()
);

create index if not exists idx_screen_share_sessions_lookup
    on public.proctoring_screen_share_sessions(exam_id, candidate_id, started_at desc);
create index if not exists idx_screen_share_sessions_exam_session
    on public.proctoring_screen_share_sessions(exam_session_id)
    where exam_session_id is not null;

alter table public.proctoring_screen_share_sessions enable row level security;

revoke all on public.proctoring_screen_share_sessions from anon, authenticated;
grant all on public.proctoring_screen_share_sessions to service_role;

commit;

