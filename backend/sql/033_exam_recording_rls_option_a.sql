-- =====================================================================
-- 033 — Option A Recording Security: Dedicated Service Role, Least-
-- Privilege Grants, Transaction-Scoped Actor Context & Strict RLS Policies
--
-- Security Architecture:
--   1. Dedicated DB role `gtst_recording_service` (NOBYPASSRLS, NOINHERIT,
--      NOSUPERUSER) serves only recording APIs, workers, queues, and recovery.
--   2. Existing shared exam role `gtst_app_user` retains zero write access to
--      all 5 recording tables, zero access to `recording_upload_jobs` and
--      `recording_audit_logs`, and strict `candidate_id` ownership SELECT-only
--      RLS on sessions/tracks/segments when transaction actor context is bound.
--   3. Transaction-scoped local claims (`gtst.actor_role`, `gtst.actor_id`,
--      `gtst.candidate_id`) are checked on every query; zero `USING (true)` or
--      `WITH CHECK (true)` policies exist.
--   4. Admin operations verify live `admin_users` (`is_active = true AND
--      role = 'admin'`) directly inside RLS via `gtst_is_verified_admin()`.
-- =====================================================================

begin;

-- 1. Dedicated least-privilege roles (NOLOGIN in versioned migration;
--    runtime LOGIN passwords are provisioned strictly out-of-band via
--    secrets management or test bootstrap, never hardcoded in SQL).
do $$
begin
    if not exists (select 1 from pg_roles where rolname = 'gtst_recording_service') then
        create role gtst_recording_service with
            nologin
            nosuperuser
            nocreatedb
            nocreaterole
            noinherit
            noreplication
            nobypassrls;
    else
        alter role gtst_recording_service with
            nosuperuser
            nocreatedb
            nocreaterole
            noinherit
            noreplication
            nobypassrls;
    end if;

    if not exists (select 1 from pg_roles where rolname = 'gtst_app_user') then
        create role gtst_app_user with
            nologin
            nosuperuser
            nocreatedb
            nocreaterole
            noinherit
            noreplication
            nobypassrls;
    end if;
end $$;

-- 2. Performance indexes supporting RLS ownership & worker lock predicates
create index if not exists idx_exam_rec_sessions_ownership
    on public.exam_recording_sessions(id, exam_id, candidate_id, worker_id);

create index if not exists idx_exam_rec_tracks_ownership
    on public.exam_recording_tracks(id, recording_id, candidate_id);

create index if not exists idx_rec_upload_jobs_worker_lock
    on public.recording_upload_jobs(locked_by_worker, status, locked_until)
    where locked_by_worker is not null;

create index if not exists idx_rec_upload_jobs_segment_worker
    on public.recording_upload_jobs(segment_id, locked_by_worker, status);

-- 3. Strict helper predicates (safe GUC parsing & acyclic ownership checks)
create or replace function public.gtst_setting_text(p_key text)
returns text
language sql
stable
set search_path = public, pg_temp
as $$
    select nullif(btrim(current_setting(p_key, true)), '');
$$;

create or replace function public.gtst_setting_uuid(p_key text)
returns uuid
language plpgsql
stable
set search_path = public, pg_temp
as $$
declare
    raw_val text;
begin
    raw_val := public.gtst_setting_text(p_key);
    if raw_val is null then
        return null;
    end if;
    if raw_val ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        return raw_val::uuid;
    end if;
    return null;
end;
$$;

create or replace function public.gtst_is_verified_admin()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
    select public.gtst_setting_text('gtst.actor_role') = 'ADMIN'
       and exists (
           select 1
           from public.admin_users au
           where au.id = public.gtst_setting_uuid('gtst.actor_id')
             and au.is_active = true
             and au.role = 'admin'
       );
$$;

create or replace function public.gtst_recording_session_matches(
    p_recording_id uuid,
    p_exam_id uuid,
    p_candidate_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
    select exists (
        select 1
        from public.exam_recording_sessions s
        where s.id = p_recording_id
          and s.exam_id = p_exam_id
          and s.candidate_id = p_candidate_id
    );
$$;

create or replace function public.gtst_track_belongs_to_recording(
    p_track_id uuid,
    p_recording_id uuid,
    p_candidate_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
    select exists (
        select 1
        from public.exam_recording_tracks t
        where t.id = p_track_id
          and t.recording_id = p_recording_id
          and t.candidate_id = p_candidate_id
    );
$$;

create or replace function public.gtst_segment_matches(
    p_segment_id uuid,
    p_recording_id uuid,
    p_exam_id uuid,
    p_candidate_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
    select exists (
        select 1
        from public.exam_recording_segments seg
        where seg.id = p_segment_id
          and seg.recording_id = p_recording_id
          and seg.exam_id = p_exam_id
          and seg.candidate_id = p_candidate_id
    );
$$;

create or replace function public.gtst_worker_owns_recording_session(
    p_recording_id uuid,
    p_exam_id uuid,
    p_candidate_id uuid,
    p_worker_id text
)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
    select p_worker_id is not null
       and exists (
           select 1
           from public.exam_recording_sessions s
           where s.id = p_recording_id
             and s.exam_id = p_exam_id
             and s.candidate_id = p_candidate_id
             and s.worker_id = p_worker_id
       );
$$;

create or replace function public.gtst_worker_holds_recording_job(
    p_recording_id uuid,
    p_worker_id text
)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
    select p_worker_id is not null
       and exists (
           select 1
           from public.recording_upload_jobs j
           where j.recording_id = p_recording_id
             and j.locked_by_worker = p_worker_id
             and j.status in ('UPLOADING', 'VERIFYING')
       );
$$;

create or replace function public.gtst_worker_holds_segment_job(
    p_segment_id uuid,
    p_worker_id text
)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
    select p_worker_id is not null
       and exists (
           select 1
           from public.recording_upload_jobs j
           where j.segment_id = p_segment_id
             and j.locked_by_worker = p_worker_id
             and j.status in ('UPLOADING', 'VERIFYING')
       );
$$;

revoke all on function
    public.gtst_setting_text(text),
    public.gtst_setting_uuid(text),
    public.gtst_is_verified_admin(),
    public.gtst_recording_session_matches(uuid, uuid, uuid),
    public.gtst_track_belongs_to_recording(uuid, uuid, uuid),
    public.gtst_segment_matches(uuid, uuid, uuid, uuid),
    public.gtst_worker_owns_recording_session(uuid, uuid, uuid, text),
    public.gtst_worker_holds_recording_job(uuid, text),
    public.gtst_worker_holds_segment_job(uuid, text)
from public, anon, authenticated;

grant execute on function
    public.gtst_setting_text(text),
    public.gtst_setting_uuid(text),
    public.gtst_recording_session_matches(uuid, uuid, uuid)
to gtst_app_user, gtst_recording_service;

grant execute on function
    public.gtst_is_verified_admin(),
    public.gtst_track_belongs_to_recording(uuid, uuid, uuid),
    public.gtst_segment_matches(uuid, uuid, uuid, uuid),
    public.gtst_worker_owns_recording_session(uuid, uuid, uuid, text),
    public.gtst_worker_holds_recording_job(uuid, text),
    public.gtst_worker_holds_segment_job(uuid, text)
to gtst_recording_service;

-- 4. Re-assert RLS & Reset Table Privileges to Exact Least Privilege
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
from public, anon, authenticated, gtst_app_user, gtst_recording_service;

-- Exam pool role (`gtst_app_user`): strict read-only SELECT on student-facing metadata tables, ZERO write grants,
-- and ZERO access to upload jobs or audit logs.
grant select on table
    public.exam_recording_sessions,
    public.exam_recording_tracks,
    public.exam_recording_segments
to gtst_app_user;

-- Recording pool role (`gtst_recording_service`):
grant usage on schema public to gtst_recording_service;
grant select, insert, update on table
    public.exam_recording_sessions,
    public.exam_recording_tracks,
    public.exam_recording_segments,
    public.recording_upload_jobs
to gtst_recording_service;

-- Audit log is strictly append-only (SELECT/INSERT only; no UPDATE/DELETE).
grant select, insert on table
    public.recording_audit_logs
to gtst_recording_service;

-- Minimum SELECT-only grants on exam context tables queried by RecordingRepository / StudentRecordingWorker
grant select on table
    public.exams,
    public.exam_candidates,
    public.exam_sessions,
    public.live_proctoring_sessions
to gtst_recording_service;

-- 5. Least-Privilege RLS Policies Across All 5 Tables
-- ---------------------------------------------------------------------
-- 5a. public.exam_recording_sessions
-- ---------------------------------------------------------------------
drop policy if exists rec_sessions_student_select on public.exam_recording_sessions;
create policy rec_sessions_student_select
    on public.exam_recording_sessions
    for select
    to gtst_app_user
    using (
        public.gtst_setting_text('gtst.actor_role') = 'STUDENT'
        and public.gtst_setting_uuid('gtst.candidate_id') is not null
        and candidate_id = public.gtst_setting_uuid('gtst.candidate_id')
    );

drop policy if exists rec_sessions_admin_select on public.exam_recording_sessions;
create policy rec_sessions_admin_select
    on public.exam_recording_sessions
    for select
    to gtst_recording_service
    using (public.gtst_is_verified_admin());

drop policy if exists rec_sessions_admin_update on public.exam_recording_sessions;
create policy rec_sessions_admin_update
    on public.exam_recording_sessions
    for update
    to gtst_recording_service
    using (public.gtst_is_verified_admin())
    with check (public.gtst_is_verified_admin());

drop policy if exists rec_sessions_worker_select on public.exam_recording_sessions;
create policy rec_sessions_worker_select
    on public.exam_recording_sessions
    for select
    to gtst_recording_service
    using (
        public.gtst_setting_text('gtst.actor_role') = 'WORKER'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and (
            public.gtst_setting_uuid('gtst.candidate_id') is null
            or candidate_id = public.gtst_setting_uuid('gtst.candidate_id')
        )
        and (
            worker_id = public.gtst_setting_text('gtst.actor_id')
            or status = 'RECONNECTING'
            or public.gtst_worker_holds_recording_job(id, public.gtst_setting_text('gtst.actor_id'))
        )
    );

drop policy if exists rec_sessions_worker_insert on public.exam_recording_sessions;
create policy rec_sessions_worker_insert
    on public.exam_recording_sessions
    for insert
    to gtst_recording_service
    with check (
        public.gtst_setting_text('gtst.actor_role') = 'WORKER'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and worker_id = public.gtst_setting_text('gtst.actor_id')
        and public.gtst_setting_uuid('gtst.candidate_id') is not null
        and candidate_id = public.gtst_setting_uuid('gtst.candidate_id')
    );

drop policy if exists rec_sessions_worker_update on public.exam_recording_sessions;
create policy rec_sessions_worker_update
    on public.exam_recording_sessions
    for update
    to gtst_recording_service
    using (
        public.gtst_setting_text('gtst.actor_role') = 'WORKER'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and (
            public.gtst_setting_uuid('gtst.candidate_id') is null
            or candidate_id = public.gtst_setting_uuid('gtst.candidate_id')
        )
        and (
            worker_id = public.gtst_setting_text('gtst.actor_id')
            or status = 'RECONNECTING'
            or public.gtst_worker_holds_recording_job(id, public.gtst_setting_text('gtst.actor_id'))
        )
    )
    with check (
        public.gtst_setting_text('gtst.actor_role') = 'WORKER'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and (
            public.gtst_setting_uuid('gtst.candidate_id') is null
            or candidate_id = public.gtst_setting_uuid('gtst.candidate_id')
        )
        and (
            worker_id = public.gtst_setting_text('gtst.actor_id')
            or public.gtst_worker_holds_recording_job(id, public.gtst_setting_text('gtst.actor_id'))
        )
    );

drop policy if exists rec_sessions_recovery_select on public.exam_recording_sessions;
create policy rec_sessions_recovery_select
    on public.exam_recording_sessions
    for select
    to gtst_recording_service
    using (
        public.gtst_setting_text('gtst.actor_role') = 'RECOVERY'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and status in ('RECORDING', 'RECONNECTING')
    );

drop policy if exists rec_sessions_recovery_update on public.exam_recording_sessions;
create policy rec_sessions_recovery_update
    on public.exam_recording_sessions
    for update
    to gtst_recording_service
    using (
        public.gtst_setting_text('gtst.actor_role') = 'RECOVERY'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and status = 'RECORDING'
        and worker_id <> public.gtst_setting_text('gtst.actor_id')
    )
    with check (
        public.gtst_setting_text('gtst.actor_role') = 'RECOVERY'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and status = 'RECONNECTING'
    );

-- ---------------------------------------------------------------------
-- 5b. public.exam_recording_tracks
-- ---------------------------------------------------------------------
drop policy if exists rec_tracks_student_select on public.exam_recording_tracks;
create policy rec_tracks_student_select
    on public.exam_recording_tracks
    for select
    to gtst_app_user
    using (
        public.gtst_setting_text('gtst.actor_role') = 'STUDENT'
        and public.gtst_setting_uuid('gtst.candidate_id') is not null
        and candidate_id = public.gtst_setting_uuid('gtst.candidate_id')
        and public.gtst_recording_session_matches(recording_id, exam_id, candidate_id)
    );

drop policy if exists rec_tracks_admin_select on public.exam_recording_tracks;
create policy rec_tracks_admin_select
    on public.exam_recording_tracks
    for select
    to gtst_recording_service
    using (public.gtst_is_verified_admin());

drop policy if exists rec_tracks_worker_select on public.exam_recording_tracks;
create policy rec_tracks_worker_select
    on public.exam_recording_tracks
    for select
    to gtst_recording_service
    using (
        public.gtst_setting_text('gtst.actor_role') = 'WORKER'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and (
            public.gtst_setting_uuid('gtst.candidate_id') is null
            or candidate_id = public.gtst_setting_uuid('gtst.candidate_id')
        )
        and public.gtst_worker_owns_recording_session(
            recording_id, exam_id, candidate_id, public.gtst_setting_text('gtst.actor_id')
        )
    );

drop policy if exists rec_tracks_worker_insert on public.exam_recording_tracks;
create policy rec_tracks_worker_insert
    on public.exam_recording_tracks
    for insert
    to gtst_recording_service
    with check (
        public.gtst_setting_text('gtst.actor_role') = 'WORKER'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and public.gtst_setting_uuid('gtst.candidate_id') is not null
        and candidate_id = public.gtst_setting_uuid('gtst.candidate_id')
        and public.gtst_worker_owns_recording_session(
            recording_id, exam_id, candidate_id, public.gtst_setting_text('gtst.actor_id')
        )
    );

drop policy if exists rec_tracks_worker_update on public.exam_recording_tracks;
create policy rec_tracks_worker_update
    on public.exam_recording_tracks
    for update
    to gtst_recording_service
    using (
        public.gtst_setting_text('gtst.actor_role') = 'WORKER'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and (
            public.gtst_setting_uuid('gtst.candidate_id') is null
            or candidate_id = public.gtst_setting_uuid('gtst.candidate_id')
        )
        and public.gtst_worker_owns_recording_session(
            recording_id, exam_id, candidate_id, public.gtst_setting_text('gtst.actor_id')
        )
    )
    with check (
        public.gtst_setting_text('gtst.actor_role') = 'WORKER'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and public.gtst_worker_owns_recording_session(
            recording_id, exam_id, candidate_id, public.gtst_setting_text('gtst.actor_id')
        )
    );

-- ---------------------------------------------------------------------
-- 5c. public.exam_recording_segments
-- ---------------------------------------------------------------------
drop policy if exists rec_segments_student_select on public.exam_recording_segments;
create policy rec_segments_student_select
    on public.exam_recording_segments
    for select
    to gtst_app_user
    using (
        public.gtst_setting_text('gtst.actor_role') = 'STUDENT'
        and public.gtst_setting_uuid('gtst.candidate_id') is not null
        and candidate_id = public.gtst_setting_uuid('gtst.candidate_id')
        and public.gtst_recording_session_matches(recording_id, exam_id, candidate_id)
    );

drop policy if exists rec_segments_admin_select on public.exam_recording_segments;
create policy rec_segments_admin_select
    on public.exam_recording_segments
    for select
    to gtst_recording_service
    using (public.gtst_is_verified_admin());

drop policy if exists rec_segments_admin_update on public.exam_recording_segments;
create policy rec_segments_admin_update
    on public.exam_recording_segments
    for update
    to gtst_recording_service
    using (public.gtst_is_verified_admin())
    with check (public.gtst_is_verified_admin());

drop policy if exists rec_segments_worker_select on public.exam_recording_segments;
create policy rec_segments_worker_select
    on public.exam_recording_segments
    for select
    to gtst_recording_service
    using (
        public.gtst_setting_text('gtst.actor_role') = 'WORKER'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and (
            public.gtst_setting_uuid('gtst.candidate_id') is null
            or candidate_id = public.gtst_setting_uuid('gtst.candidate_id')
        )
        and public.gtst_recording_session_matches(recording_id, exam_id, candidate_id)
        and (
            public.gtst_worker_owns_recording_session(
                recording_id, exam_id, candidate_id, public.gtst_setting_text('gtst.actor_id')
            )
            or public.gtst_worker_holds_recording_job(recording_id, public.gtst_setting_text('gtst.actor_id'))
            or public.gtst_worker_holds_segment_job(id, public.gtst_setting_text('gtst.actor_id'))
        )
    );

drop policy if exists rec_segments_worker_insert on public.exam_recording_segments;
create policy rec_segments_worker_insert
    on public.exam_recording_segments
    for insert
    to gtst_recording_service
    with check (
        public.gtst_setting_text('gtst.actor_role') = 'WORKER'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and public.gtst_setting_uuid('gtst.candidate_id') is not null
        and candidate_id = public.gtst_setting_uuid('gtst.candidate_id')
        and (
            track_record_id is null
            or public.gtst_track_belongs_to_recording(track_record_id, recording_id, candidate_id)
        )
        and public.gtst_worker_owns_recording_session(
            recording_id, exam_id, candidate_id, public.gtst_setting_text('gtst.actor_id')
        )
    );

drop policy if exists rec_segments_worker_update on public.exam_recording_segments;
create policy rec_segments_worker_update
    on public.exam_recording_segments
    for update
    to gtst_recording_service
    using (
        public.gtst_setting_text('gtst.actor_role') = 'WORKER'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and (
            public.gtst_setting_uuid('gtst.candidate_id') is null
            or candidate_id = public.gtst_setting_uuid('gtst.candidate_id')
        )
        and public.gtst_recording_session_matches(recording_id, exam_id, candidate_id)
        and (
            public.gtst_worker_owns_recording_session(
                recording_id, exam_id, candidate_id, public.gtst_setting_text('gtst.actor_id')
            )
            or public.gtst_worker_holds_segment_job(id, public.gtst_setting_text('gtst.actor_id'))
        )
    )
    with check (
        public.gtst_setting_text('gtst.actor_role') = 'WORKER'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and public.gtst_recording_session_matches(recording_id, exam_id, candidate_id)
        and (
            public.gtst_worker_owns_recording_session(
                recording_id, exam_id, candidate_id, public.gtst_setting_text('gtst.actor_id')
            )
            or public.gtst_worker_holds_segment_job(id, public.gtst_setting_text('gtst.actor_id'))
        )
    );

drop policy if exists rec_segments_recovery_select on public.exam_recording_segments;
create policy rec_segments_recovery_select
    on public.exam_recording_segments
    for select
    to gtst_recording_service
    using (
        public.gtst_setting_text('gtst.actor_role') = 'RECOVERY'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and upload_status in ('UPLOADING', 'VERIFYING', 'RETRY_WAIT')
    );

drop policy if exists rec_segments_recovery_update on public.exam_recording_segments;
create policy rec_segments_recovery_update
    on public.exam_recording_segments
    for update
    to gtst_recording_service
    using (
        public.gtst_setting_text('gtst.actor_role') = 'RECOVERY'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and upload_status in ('UPLOADING', 'VERIFYING')
    )
    with check (
        public.gtst_setting_text('gtst.actor_role') = 'RECOVERY'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and upload_status = 'RETRY_WAIT'
    );

-- ---------------------------------------------------------------------
-- 5d. public.recording_upload_jobs
-- ---------------------------------------------------------------------
drop policy if exists rec_jobs_admin_select on public.recording_upload_jobs;
create policy rec_jobs_admin_select
    on public.recording_upload_jobs
    for select
    to gtst_recording_service
    using (public.gtst_is_verified_admin());

drop policy if exists rec_jobs_admin_update on public.recording_upload_jobs;
create policy rec_jobs_admin_update
    on public.recording_upload_jobs
    for update
    to gtst_recording_service
    using (public.gtst_is_verified_admin())
    with check (public.gtst_is_verified_admin());

drop policy if exists rec_jobs_worker_select on public.recording_upload_jobs;
create policy rec_jobs_worker_select
    on public.recording_upload_jobs
    for select
    to gtst_recording_service
    using (
        public.gtst_setting_text('gtst.actor_role') = 'WORKER'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and (
            locked_by_worker = public.gtst_setting_text('gtst.actor_id')
            or status in ('PENDING', 'STAGED', 'RETRY_WAIT')
            or public.gtst_worker_owns_recording_session(
                recording_id, exam_id, candidate_id, public.gtst_setting_text('gtst.actor_id')
            )
        )
    );

drop policy if exists rec_jobs_worker_insert on public.recording_upload_jobs;
create policy rec_jobs_worker_insert
    on public.recording_upload_jobs
    for insert
    to gtst_recording_service
    with check (
        public.gtst_setting_text('gtst.actor_role') = 'WORKER'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and public.gtst_setting_uuid('gtst.candidate_id') is not null
        and candidate_id = public.gtst_setting_uuid('gtst.candidate_id')
        and public.gtst_segment_matches(segment_id, recording_id, exam_id, candidate_id)
        and public.gtst_worker_owns_recording_session(
            recording_id, exam_id, candidate_id, public.gtst_setting_text('gtst.actor_id')
        )
    );

drop policy if exists rec_jobs_worker_update on public.recording_upload_jobs;
create policy rec_jobs_worker_update
    on public.recording_upload_jobs
    for update
    to gtst_recording_service
    using (
        public.gtst_setting_text('gtst.actor_role') = 'WORKER'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and (
            (
                locked_by_worker = public.gtst_setting_text('gtst.actor_id')
                and status in ('UPLOADING', 'VERIFYING')
            )
            or (
                status in ('PENDING', 'STAGED', 'RETRY_WAIT')
                and (locked_until is null or locked_until <= now())
            )
        )
    )
    with check (
        public.gtst_setting_text('gtst.actor_role') = 'WORKER'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and (
            locked_by_worker = public.gtst_setting_text('gtst.actor_id')
            or (
                locked_by_worker is null
                and status = 'RETRY_WAIT'
            )
        )
    );

drop policy if exists rec_jobs_recovery_select on public.recording_upload_jobs;
create policy rec_jobs_recovery_select
    on public.recording_upload_jobs
    for select
    to gtst_recording_service
    using (
        public.gtst_setting_text('gtst.actor_role') = 'RECOVERY'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and status in ('UPLOADING', 'VERIFYING', 'RETRY_WAIT')
    );

drop policy if exists rec_jobs_recovery_update on public.recording_upload_jobs;
create policy rec_jobs_recovery_update
    on public.recording_upload_jobs
    for update
    to gtst_recording_service
    using (
        public.gtst_setting_text('gtst.actor_role') = 'RECOVERY'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and status in ('UPLOADING', 'VERIFYING')
        and (locked_until is null or locked_until <= now() or locked_by_worker is null)
    )
    with check (
        public.gtst_setting_text('gtst.actor_role') = 'RECOVERY'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and status = 'RETRY_WAIT'
        and locked_by_worker is null
        and locked_until is null
    );

-- ---------------------------------------------------------------------
-- 5e. public.recording_audit_logs (append-only; ZERO UPDATE/DELETE policies)
-- ---------------------------------------------------------------------
drop policy if exists rec_audit_admin_select on public.recording_audit_logs;
create policy rec_audit_admin_select
    on public.recording_audit_logs
    for select
    to gtst_recording_service
    using (public.gtst_is_verified_admin());

drop policy if exists rec_audit_admin_insert on public.recording_audit_logs;
create policy rec_audit_admin_insert
    on public.recording_audit_logs
    for insert
    to gtst_recording_service
    with check (
        public.gtst_is_verified_admin()
        and actor_role = 'ADMIN'
        and actor_id = public.gtst_setting_text('gtst.actor_id')
    );

drop policy if exists rec_audit_worker_insert on public.recording_audit_logs;
create policy rec_audit_worker_insert
    on public.recording_audit_logs
    for insert
    to gtst_recording_service
    with check (
        public.gtst_setting_text('gtst.actor_role') = 'WORKER'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and actor_role = 'WORKER'
        and actor_id = public.gtst_setting_text('gtst.actor_id')
    );

drop policy if exists rec_audit_recovery_insert on public.recording_audit_logs;
create policy rec_audit_recovery_insert
    on public.recording_audit_logs
    for insert
    to gtst_recording_service
    with check (
        public.gtst_setting_text('gtst.actor_role') = 'RECOVERY'
        and public.gtst_setting_text('gtst.actor_id') is not null
        and actor_role = 'SYSTEM'
        and actor_id = public.gtst_setting_text('gtst.actor_id')
    );

commit;
