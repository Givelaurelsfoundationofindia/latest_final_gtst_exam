-- =====================================================================
-- 027 — Device Capabilities, Monitoring Platform & Live Microphone Status
--
-- Purely additive upgrade building on 024/025/026:
--   * Adds monitoring_platform ('DESKTOP_WEB' | 'MOBILE_BROWSER' | 'ANDROID_APP'),
--     microphone_status ('UNKNOWN' | 'ACTIVE' | 'MUTED' | 'NO_SIGNAL' | 'DENIED' | 'UNAVAILABLE'),
--     and normalized browser_capabilities (jsonb) to live_proctoring_sessions.
--   * Adds monitoring_platform & browser_capabilities to proctoring_screen_share_sessions.
--   * Extends live_proctoring_events.event_type check constraint for
--     capability detection, mic status transitions, and native Android MediaProjection.
-- =====================================================================

begin;

alter table public.live_proctoring_sessions
    add column if not exists monitoring_platform text not null default 'DESKTOP_WEB'
        check (monitoring_platform in ('DESKTOP_WEB', 'MOBILE_BROWSER', 'ANDROID_APP')),
    add column if not exists microphone_status text not null default 'UNKNOWN'
        check (microphone_status in ('UNKNOWN', 'ACTIVE', 'MUTED', 'NO_SIGNAL', 'DENIED', 'UNAVAILABLE')),
    add column if not exists browser_capabilities jsonb;

create index if not exists idx_live_proctoring_sessions_platform
    on public.live_proctoring_sessions(exam_id, monitoring_platform);

alter table public.proctoring_screen_share_sessions
    add column if not exists monitoring_platform text
        check (monitoring_platform is null or monitoring_platform in ('DESKTOP_WEB', 'MOBILE_BROWSER', 'ANDROID_APP')),
    add column if not exists browser_capabilities jsonb;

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
        'CONNECTION_QUALITY_DEGRADED',
        'MICROPHONE_STATUS_CHANGED', 'CAPABILITIES_DETECTED',
        'ANDROID_PROJECTION_ACTIVE', 'ANDROID_PROJECTION_STOPPED', 'ANDROID_PROJECTION_DENIED'
    ));

commit;

