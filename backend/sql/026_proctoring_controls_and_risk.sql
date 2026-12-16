-- =====================================================================
-- 026 — Proctoring Security Engine, Risk Scoring, Alerts & Admin Controls
--
-- Purely additive upgrade building on 017/019/020/022/023/024/025:
--   * Extends exam_sessions statuses with PAUSED and TERMINATED plus
--     pause duration tracking and server-owned risk_score / risk_level.
--   * Extends guard_exam_session_status(), submit_exam_attempt(),
--     finalize_exam_attempt(), and admin_reset/delete guards cleanly.
--   * Adds transactional FOR UPDATE admin intervention RPCs:
--       admin_pause_exam_session
--       admin_resume_exam_session
--       admin_force_submit_exam_session
--       admin_terminate_exam_session
--   * Extends exam_events and record_exam_event() with Phase 5 security events.
--   * Creates proctoring_policies, proctoring_alerts, proctoring_actions,
--     and proctoring_evidence (metadata only; never stores video binaries).
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1. Extend exam_sessions schema & status constraint
-- ---------------------------------------------------------------------
do $$
declare
    c record;
begin
    for c in
        select conname
        from pg_constraint
        where conrelid = 'public.exam_sessions'::regclass
          and contype = 'c'
          and pg_get_constraintdef(oid) ilike '%status%'
          and conname <> 'exam_sessions_submitted_at_required'
    loop
        execute format('alter table public.exam_sessions drop constraint %I', c.conname);
    end loop;
end $$;

alter table public.exam_sessions
    add constraint exam_sessions_status_check
    check (status in ('NOT_STARTED', 'IN_PROGRESS', 'PAUSED', 'SUBMITTED', 'TERMINATED', 'BLOCKED'));

alter table public.exam_sessions
    add column if not exists paused_at timestamptz,
    add column if not exists pause_reason text,
    add column if not exists total_paused_seconds integer not null default 0 check (total_paused_seconds >= 0),
    add column if not exists terminated_at timestamptz,
    add column if not exists termination_reason text,
    add column if not exists terminated_by uuid references public.admin_users(id) on delete set null,
    add column if not exists risk_score integer not null default 0 check (risk_score >= 0),
    add column if not exists risk_level text not null default 'LOW' check (risk_level in ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL'));

-- ---------------------------------------------------------------------
-- 2. Extend exam_events & trigger guard
-- ---------------------------------------------------------------------
alter table public.exam_events
    add column if not exists risk_weight integer not null default 0,
    add column if not exists metadata jsonb;

create or replace function guard_exam_session_status()
returns trigger language plpgsql set search_path = public as $$
begin
    if new.status is distinct from old.status
       and (old.status in ('SUBMITTED', 'BLOCKED', 'TERMINATED') or new.status = 'NOT_STARTED') then
        raise exception 'Exam attempt status % is final and cannot change to %', old.status, new.status
            using errcode = 'check_violation';
    end if;
    return new;
end $$;

-- ---------------------------------------------------------------------
-- 3. Update finalization & submission RPCs for PAUSED / TERMINATED safety
-- ---------------------------------------------------------------------
create or replace function finalize_exam_attempt(p_session_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
    s exam_sessions%rowtype;
    score numeric;
    maximum numeric;
    attempted integer;
    v_extra_pause integer := 0;
begin
    select * into s from exam_sessions where id = p_session_id for update;
    if not found then return jsonb_build_object('code', 'NOT_FOUND'); end if;
    if s.status not in ('IN_PROGRESS', 'PAUSED', 'SUBMITTED') then
        return jsonb_build_object('code', 'NOT_IN_PROGRESS', 'status', s.status);
    end if;
    if s.sequence_initialized_at is null then
        return jsonb_build_object('code', 'SEQUENCE_REQUIRED');
    end if;

    select coalesce(sum(case when a.selected_option = q.correct_option then q.marks else 0 end), 0),
           coalesce(sum(q.marks), 0),
           count(a.selected_option)
    into score, maximum, attempted
    from exam_attempt_questions q
    left join exam_answers a on a.session_id = q.session_id and a.question_id = q.question_id
    where q.session_id = s.id;

    if s.status in ('IN_PROGRESS', 'PAUSED') then
        if s.status = 'PAUSED' and s.paused_at is not null then
            v_extra_pause := greatest(0, floor(extract(epoch from (clock_timestamp() - s.paused_at)))::integer);
        end if;
        update exam_sessions
        set status = 'SUBMITTED',
            submitted_at = clock_timestamp(),
            last_activity_at = clock_timestamp(),
            paused_at = null,
            total_paused_seconds = coalesce(total_paused_seconds, 0) + v_extra_pause,
            question_started_at = null,
            total_score = score,
            max_score = maximum
        where id = s.id
        returning * into s;

        insert into student_presence(candidate_id, stage, updated_at)
        values(s.candidate_id, 'COMPLETED', clock_timestamp())
        on conflict (candidate_id) do update
        set stage = 'COMPLETED', updated_at = excluded.updated_at;
    end if;

    return jsonb_build_object(
        'status', s.status,
        'submittedAt', s.submitted_at,
        'attemptedCount', attempted,
        'totalQuestions', s.total_questions
    );
end $$;

create or replace function submit_exam_attempt(p_session_id uuid, p_candidate_id uuid, p_login_session_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare s exam_sessions%rowtype;
begin
    if not assert_exam_login_session(p_candidate_id, p_login_session_id) then
        return jsonb_build_object('code', 'ACTIVE_SESSION_REQUIRED');
    end if;
    select * into s from exam_sessions where id = p_session_id for update;
    if not found then return jsonb_build_object('code', 'NOT_FOUND'); end if;
    if s.candidate_id <> p_candidate_id then return jsonb_build_object('code', 'FORBIDDEN'); end if;
    if s.status = 'PAUSED' then return jsonb_build_object('code', 'NOT_IN_PROGRESS', 'status', s.status); end if;
    return finalize_exam_attempt(s.id);
end $$;

-- ---------------------------------------------------------------------
-- 4. Update record_exam_event with Phase 5 security events
-- ---------------------------------------------------------------------
create or replace function record_exam_event(
    p_session_id uuid, p_candidate_id uuid, p_login_session_id uuid,
    p_client_event_id uuid, p_event_type text, p_event_message text,
    p_occurred_at timestamptz, p_is_violation boolean
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare s exam_sessions%rowtype; ev exam_events%rowtype; stamp timestamptz; observed timestamptz;
begin
    if not assert_exam_login_session(p_candidate_id, p_login_session_id) then
        return jsonb_build_object('code', 'ACTIVE_SESSION_REQUIRED');
    end if;
    select * into s from exam_sessions where id = p_session_id for update;
    if not found then return jsonb_build_object('code', 'NOT_FOUND'); end if;
    if s.candidate_id <> p_candidate_id then return jsonb_build_object('code', 'FORBIDDEN'); end if;
    if p_event_type not in (
        'MULTIPLE_FACE', 'NO_FACE', 'CAMERA_DISABLED', 'MICROPHONE_DISABLED',
        'TAB_SWITCH', 'WINDOW_BLUR', 'FULLSCREEN_EXIT', 'RIGHT_CLICK', 'COPY_PASTE',
        'NETWORK_DISCONNECT', 'NETWORK_RECONNECT', 'EXAM_LEFT',
        'TAB_HIDDEN', 'TAB_VISIBLE', 'COPY_ATTEMPT', 'PASTE_ATTEMPT',
        'SCREEN_STOPPED', 'CAMERA_STOPPED', 'NETWORK_DISCONNECTED',
        'NETWORK_RECONNECTED', 'MULTIPLE_SESSION', 'ADMIN_WARNING'
    ) then
        return jsonb_build_object('code', 'INVALID_EVENT');
    end if;
    if p_client_event_id is not null then
        select * into ev from exam_events where session_id = s.id and client_event_id = p_client_event_id;
        if found then
            return jsonb_build_object(
                'success', true, 'recorded', true, 'duplicate', true, 'eventId', ev.id,
                'violation', ev.is_violation, 'violationCount', s.proctoring_warning_count, 'blocked', false
            );
        end if;
    end if;
    stamp := clock_timestamp();
    observed := coalesce(p_occurred_at, stamp);
    if observed > stamp + interval '30 seconds' or observed < coalesce(s.started_at, s.created_at) - interval '30 seconds' then
        return jsonb_build_object('code', 'INVALID_EVENT_TIME');
    end if;
    if s.status <> 'IN_PROGRESS' and not (
        s.status = 'SUBMITTED' and p_client_event_id is not null
        and p_occurred_at is not null and observed <= s.submitted_at
    ) then
        return jsonb_build_object('code', 'NOT_IN_PROGRESS', 'status', s.status);
    end if;
    insert into exam_events(session_id, event_type, event_message, warning_number, client_event_id, occurred_at, is_violation)
    values(s.id, p_event_type, left(p_event_message, 500), null, p_client_event_id, observed, coalesce(p_is_violation, false))
    returning * into ev;
    if coalesce(p_is_violation, false) then
        update exam_sessions set proctoring_warning_count = proctoring_warning_count + 1
        where id = s.id returning * into s;
    end if;
    return jsonb_build_object(
        'success', true, 'recorded', true, 'eventId', ev.id,
        'violation', ev.is_violation, 'violationCount', s.proctoring_warning_count, 'blocked', false
    );
end $$;

-- ---------------------------------------------------------------------
-- 5. Backend-authorized Admin Intervention RPCs
-- ---------------------------------------------------------------------
create or replace function admin_pause_exam_session(
    p_session_id uuid, p_admin_id uuid, p_reason text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
    s exam_sessions%rowtype;
    stamp timestamptz := clock_timestamp();
    clean_reason text := left(coalesce(nullif(btrim(p_reason), ''), 'Paused by administrator'), 500);
begin
    select * into s from exam_sessions where id = p_session_id for update;
    if not found then return jsonb_build_object('code', 'NOT_FOUND'); end if;
    if s.status <> 'IN_PROGRESS' then
        return jsonb_build_object('code', 'INVALID_STATUS', 'status', s.status);
    end if;

    update exam_sessions
    set status = 'PAUSED',
        paused_at = stamp,
        pause_reason = clean_reason,
        last_activity_at = stamp
    where id = s.id
    returning * into s;

    return jsonb_build_object(
        'success', true,
        'previousStatus', 'IN_PROGRESS',
        'session', to_jsonb(s)
    );
end $$;

create or replace function admin_resume_exam_session(
    p_session_id uuid, p_admin_id uuid, p_reason text default null
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
    s exam_sessions%rowtype;
    stamp timestamptz := clock_timestamp();
    v_paused integer := 0;
begin
    select * into s from exam_sessions where id = p_session_id for update;
    if not found then return jsonb_build_object('code', 'NOT_FOUND'); end if;
    if s.status <> 'PAUSED' then
        return jsonb_build_object('code', 'INVALID_STATUS', 'status', s.status);
    end if;

    if s.paused_at is not null then
        v_paused := greatest(0, floor(extract(epoch from (stamp - s.paused_at)))::integer);
    end if;

    update exam_sessions
    set status = 'IN_PROGRESS',
        paused_at = null,
        pause_reason = null,
        total_paused_seconds = coalesce(s.total_paused_seconds, 0) + v_paused,
        deadline_at = case when s.deadline_at is not null then s.deadline_at + make_interval(secs => v_paused) else null end,
        question_started_at = case when s.question_started_at is not null then s.question_started_at + make_interval(secs => v_paused) else null end,
        last_activity_at = stamp
    where id = s.id
    returning * into s;

    return jsonb_build_object(
        'success', true,
        'previousStatus', 'PAUSED',
        'pausedSecondsAdded', v_paused,
        'session', to_jsonb(s)
    );
end $$;

create or replace function admin_force_submit_exam_session(
    p_session_id uuid, p_admin_id uuid, p_reason text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
    s exam_sessions%rowtype;
    prev_status text;
    res jsonb;
begin
    select * into s from exam_sessions where id = p_session_id for update;
    if not found then return jsonb_build_object('code', 'NOT_FOUND'); end if;
    prev_status := s.status;
    if prev_status not in ('IN_PROGRESS', 'PAUSED') then
        return jsonb_build_object('code', 'INVALID_STATUS', 'status', prev_status);
    end if;

    res := finalize_exam_attempt(s.id);
    if res ? 'code' then return res; end if;

    select * into s from exam_sessions where id = s.id;
    return jsonb_build_object(
        'success', true,
        'previousStatus', prev_status,
        'finalize', res,
        'session', to_jsonb(s)
    );
end $$;

create or replace function admin_terminate_exam_session(
    p_session_id uuid, p_admin_id uuid, p_reason text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
    s exam_sessions%rowtype;
    prev_status text;
    stamp timestamptz := clock_timestamp();
    score numeric := 0;
    maximum numeric := 0;
    clean_reason text := left(coalesce(nullif(btrim(p_reason), ''), 'Terminated by administrator'), 500);
begin
    select * into s from exam_sessions where id = p_session_id for update;
    if not found then return jsonb_build_object('code', 'NOT_FOUND'); end if;
    prev_status := s.status;
    if prev_status not in ('NOT_STARTED', 'IN_PROGRESS', 'PAUSED') then
        return jsonb_build_object('code', 'INVALID_STATUS', 'status', prev_status);
    end if;

    if s.sequence_initialized_at is not null then
        select coalesce(sum(case when a.selected_option = q.correct_option then q.marks else 0 end), 0),
               coalesce(sum(q.marks), 0)
        into score, maximum
        from exam_attempt_questions q
        left join exam_answers a on a.session_id = q.session_id and a.question_id = q.question_id
        where q.session_id = s.id;
    end if;

    update exam_sessions
    set status = 'TERMINATED',
        terminated_at = stamp,
        termination_reason = clean_reason,
        terminated_by = p_admin_id,
        paused_at = null,
        pause_reason = null,
        question_started_at = null,
        last_activity_at = stamp,
        total_score = score,
        max_score = maximum
    where id = s.id
    returning * into s;

    insert into student_presence(candidate_id, stage, updated_at)
    values(s.candidate_id, 'COMPLETED', stamp)
    on conflict (candidate_id) do update
    set stage = 'COMPLETED', updated_at = excluded.updated_at;

    return jsonb_build_object(
        'success', true,
        'previousStatus', prev_status,
        'session', to_jsonb(s)
    );
end $$;

-- Update reset / delete guards so PAUSED attempts also block destructive reset/delete
create or replace function public.admin_reset_exam_attempts(p_exam_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    target_exam public.exams%rowtype;
    candidate_ids uuid[];
    attempt_ids uuid[];
    attempt_count integer;
    answer_count integer;
    event_count integer;
    lease_count integer;
    preflight_count integer;
    presence_count integer;
begin
    select * into target_exam from public.exams where id = p_exam_id for update;
    if not found then return jsonb_build_object('code', 'EXAM_NOT_FOUND'); end if;
    if target_exam.status = 'ACTIVE' then return jsonb_build_object('code', 'EXAM_ACTIVE'); end if;

    select coalesce(array_agg(s.id), '{}'::uuid[]), count(*)::integer
    into attempt_ids, attempt_count
    from public.exam_sessions s where s.exam_id = p_exam_id;

    if exists (select 1 from public.exam_sessions s where s.exam_id = p_exam_id and s.status in ('IN_PROGRESS', 'PAUSED')) then
        return jsonb_build_object('code', 'EXAM_HAS_ACTIVE_ATTEMPTS');
    end if;

    select coalesce(array_agg(distinct c.id), '{}'::uuid[])
    into candidate_ids
    from public.exam_candidates c
    where exists (
        select 1 from public.classes cl
        where cl.exam_id = p_exam_id
          and nullif(regexp_replace(cl.class_name, '\D', '', 'g'), '')::integer
              = nullif(regexp_replace(c.student_class, '\D', '', 'g'), '')::integer
    )
    or exists (select 1 from public.exam_sessions s where s.exam_id = p_exam_id and s.candidate_id = c.id)
    or exists (select 1 from public.exam_preflight p where p.exam_id = p_exam_id and p.candidate_id = c.id);

    if exists (
        select 1 from public.exam_sessions s
        where s.candidate_id = any(candidate_ids) and s.exam_id <> p_exam_id and s.status in ('IN_PROGRESS', 'PAUSED')
    ) then
        return jsonb_build_object('code', 'CANDIDATE_ACTIVE_IN_ANOTHER_EXAM');
    end if;

    select count(*)::integer into answer_count from public.exam_answers where session_id = any(attempt_ids);
    select count(*)::integer into event_count from public.exam_events where session_id = any(attempt_ids);

    update public.system_check_screenshots set session_id = null where session_id = any(attempt_ids);
    delete from public.exam_sessions where id = any(attempt_ids);
    delete from public.exam_preflight where exam_id = p_exam_id;
    get diagnostics preflight_count = row_count;
    delete from public.student_login_sessions where candidate_id = any(candidate_ids);
    get diagnostics lease_count = row_count;
    delete from public.student_presence where candidate_id = any(candidate_ids);
    get diagnostics presence_count = row_count;

    return jsonb_build_object(
        'success', true, 'examId', p_exam_id, 'candidateCount', cardinality(candidate_ids),
        'deletedAttempts', attempt_count, 'deletedAnswers', answer_count, 'deletedEvents', event_count,
        'releasedLoginSessions', lease_count, 'clearedPreflightRecords', preflight_count, 'clearedPresenceRecords', presence_count
    );
end $$;

create or replace function public.admin_delete_exam_completely(p_exam_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    target_exam public.exams%rowtype;
    screenshot_paths jsonb;
    attempt_count integer;
    answer_count integer;
    event_count integer;
    screenshot_count integer;
begin
    select * into target_exam from public.exams where id = p_exam_id for update;
    if not found then return jsonb_build_object('code', 'EXAM_NOT_FOUND'); end if;
    if target_exam.status = 'ACTIVE' then return jsonb_build_object('code', 'EXAM_ACTIVE'); end if;

    if exists (select 1 from public.exam_sessions where exam_id = p_exam_id and status in ('IN_PROGRESS', 'PAUSED')) then
        return jsonb_build_object('code', 'EXAM_HAS_ACTIVE_ATTEMPTS');
    end if;

    select coalesce(jsonb_agg(storage_path), '[]'::jsonb), count(*)::integer
    into screenshot_paths, screenshot_count
    from public.system_check_screenshots where exam_id = p_exam_id;

    select count(*)::integer into attempt_count from public.exam_sessions where exam_id = p_exam_id;
    select count(*)::integer into answer_count from public.exam_answers a join public.exam_sessions s on s.id = a.session_id where s.exam_id = p_exam_id;
    select count(*)::integer into event_count from public.exam_events e join public.exam_sessions s on s.id = e.session_id where s.exam_id = p_exam_id;

    delete from public.system_check_screenshots where exam_id = p_exam_id;
    delete from public.exam_sessions where exam_id = p_exam_id;
    delete from public.exams where id = p_exam_id;

    return jsonb_build_object(
        'success', true, 'examId', p_exam_id, 'deletedAttempts', attempt_count,
        'deletedAnswers', answer_count, 'deletedEvents', event_count,
        'deletedCheckInPhotos', screenshot_count, 'screenshotPaths', screenshot_paths
    );
end $$;

-- ---------------------------------------------------------------------
-- 6. New Phase B Tables: Policies, Alerts, Actions, Evidence
-- ---------------------------------------------------------------------
create table if not exists public.proctoring_policies (
    id                  uuid primary key default gen_random_uuid(),
    exam_id             uuid references public.exams(id) on delete cascade,
    event_weights       jsonb not null default '{}'::jsonb,
    warn_threshold      integer not null default 30 check (warn_threshold >= 1),
    high_risk_threshold integer not null default 60 check (high_risk_threshold >= warn_threshold),
    critical_threshold  integer not null default 100 check (critical_threshold >= high_risk_threshold),
    auto_alert_enabled  boolean not null default true,
    auto_disqualify     boolean not null default false,
    updated_by          uuid references public.admin_users(id) on delete set null,
    created_at          timestamptz not null default now(),
    updated_at          timestamptz not null default now(),
    unique (exam_id)
);

create unique index if not exists idx_proctoring_policies_global
    on public.proctoring_policies((1))
    where exam_id is null;

insert into public.proctoring_policies (
    exam_id,
    event_weights,
    warn_threshold,
    high_risk_threshold,
    critical_threshold,
    auto_alert_enabled,
    auto_disqualify
)
select
    null,
    '{
        "TAB_HIDDEN": 10,
        "TAB_VISIBLE": 0,
        "TAB_SWITCH": 10,
        "WINDOW_BLUR": 10,
        "FULLSCREEN_EXIT": 12,
        "COPY_ATTEMPT": 5,
        "PASTE_ATTEMPT": 5,
        "COPY_PASTE": 5,
        "RIGHT_CLICK": 5,
        "NO_FACE": 10,
        "MULTIPLE_FACE": 18,
        "CAMERA_STOPPED": 15,
        "CAMERA_DISABLED": 15,
        "MICROPHONE_DISABLED": 12,
        "SCREEN_STOPPED": 12,
        "NETWORK_DISCONNECTED": 2,
        "NETWORK_DISCONNECT": 2,
        "NETWORK_RECONNECTED": 0,
        "NETWORK_RECONNECT": 0,
        "MULTIPLE_SESSION": 25,
        "EXAM_LEFT": 15
    }'::jsonb,
    30,
    60,
    100,
    true,
    false
where not exists (select 1 from public.proctoring_policies where exam_id is null);

create table if not exists public.proctoring_alerts (
    id              uuid primary key default gen_random_uuid(),
    exam_id         uuid not null references public.exams(id) on delete cascade,
    candidate_id    uuid not null references public.exam_candidates(id) on delete cascade,
    exam_session_id uuid references public.exam_sessions(id) on delete set null,
    alert_type      text not null,
    severity        text not null default 'MEDIUM' check (severity in ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
    risk_score      integer not null default 0 check (risk_score >= 0),
    title           text not null,
    description     text,
    status          text not null default 'OPEN' check (status in ('OPEN', 'ACKNOWLEDGED', 'RESOLVED')),
    acknowledged_by uuid references public.admin_users(id) on delete set null,
    acknowledged_at timestamptz,
    metadata        jsonb,
    created_at      timestamptz not null default now()
);

create index if not exists idx_proctoring_alerts_exam_status
    on public.proctoring_alerts(exam_id, status, created_at desc);
create index if not exists idx_proctoring_alerts_candidate
    on public.proctoring_alerts(candidate_id, created_at desc);

create table if not exists public.proctoring_actions (
    id                   uuid primary key default gen_random_uuid(),
    exam_id              uuid not null references public.exams(id) on delete cascade,
    candidate_id         uuid not null references public.exam_candidates(id) on delete cascade,
    exam_session_id      uuid references public.exam_sessions(id) on delete set null,
    admin_id             uuid references public.admin_users(id) on delete set null,
    action_type          text not null check (action_type in ('WARN', 'PAUSE', 'RESUME', 'FORCE_SUBMIT', 'TERMINATE')),
    reason               text not null check (char_length(btrim(reason)) >= 1),
    risk_score_at_action integer not null default 0 check (risk_score_at_action >= 0),
    previous_status      text,
    resulting_status     text,
    metadata             jsonb,
    created_at           timestamptz not null default now()
);

create index if not exists idx_proctoring_actions_exam_time
    on public.proctoring_actions(exam_id, created_at desc);
create index if not exists idx_proctoring_actions_session
    on public.proctoring_actions(exam_session_id, created_at desc)
    where exam_session_id is not null;

create table if not exists public.proctoring_evidence (
    id              uuid primary key default gen_random_uuid(),
    exam_id         uuid not null references public.exams(id) on delete cascade,
    candidate_id    uuid not null references public.exam_candidates(id) on delete cascade,
    exam_session_id uuid references public.exam_sessions(id) on delete set null,
    evidence_type   text not null check (evidence_type in ('SCREENSHOT', 'WEBCAM_SNAPSHOT', 'MOCK_VIDEO_REF', 'EVENT_SNAPSHOT')),
    storage_bucket  text not null,
    storage_path    text not null,
    mime_type       text,
    file_size_bytes bigint check (file_size_bytes is null or file_size_bytes >= 0),
    metadata        jsonb,
    captured_at     timestamptz not null default now()
);

create index if not exists idx_proctoring_evidence_lookup
    on public.proctoring_evidence(exam_id, candidate_id, captured_at desc);

-- ---------------------------------------------------------------------
-- 7. Permissions & Row Level Security (service_role only)
-- ---------------------------------------------------------------------
alter table public.proctoring_policies enable row level security;
alter table public.proctoring_alerts enable row level security;
alter table public.proctoring_actions enable row level security;
alter table public.proctoring_evidence enable row level security;

revoke all on
    public.proctoring_policies,
    public.proctoring_alerts,
    public.proctoring_actions,
    public.proctoring_evidence
from anon, authenticated;

grant all on
    public.proctoring_policies,
    public.proctoring_alerts,
    public.proctoring_actions,
    public.proctoring_evidence
to service_role;

revoke all on function
    public.admin_pause_exam_session(uuid, uuid, text),
    public.admin_resume_exam_session(uuid, uuid, text),
    public.admin_force_submit_exam_session(uuid, uuid, text),
    public.admin_terminate_exam_session(uuid, uuid, text)
from public, anon, authenticated;

grant execute on function
    public.admin_pause_exam_session(uuid, uuid, text),
    public.admin_resume_exam_session(uuid, uuid, text),
    public.admin_force_submit_exam_session(uuid, uuid, text),
    public.admin_terminate_exam_session(uuid, uuid, text)
to service_role;

commit;

