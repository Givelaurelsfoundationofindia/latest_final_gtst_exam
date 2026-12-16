-- ============================================================================
-- Migration 029: Database-Enforced Writer Fencing
--
-- Enforces authoritative writer epoch validation directly inside the PostgreSQL
-- engine. Any write attempt (direct SQL or RPC) bearing an epoch strictly lower
-- than the database watermark is rejected with SQLSTATE 55000 (DATABASE_FENCING_REJECTED).
-- When status = 'ENFORCED', writes lacking transaction-scoped tokens are also rejected.
-- ============================================================================

-- 1. Fencing Watermark Table
CREATE TABLE IF NOT EXISTS public.database_writer_fence (
    fence_key VARCHAR(64) PRIMARY KEY,
    max_epoch BIGINT NOT NULL DEFAULT 1,
    active_token VARCHAR(128),
    status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Seed initial fence row
INSERT INTO public.database_writer_fence (fence_key, max_epoch, active_token, status)
VALUES ('exam_writer_fence', 1, 'initial-bootstrap-token', 'ACTIVE')
ON CONFLICT (fence_key) DO NOTHING;

-- 2. Enforce Fencing Trigger Function
CREATE OR REPLACE FUNCTION public.enforce_writer_fence()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_max_epoch BIGINT;
    v_req_epoch BIGINT;
    v_req_token VARCHAR(128);
    v_req_epoch_str TEXT;
BEGIN
    -- Allow explicit bypass for admin schema migrations or recovery scripts
    IF current_setting('gtst.bypass_fencing', true) = 'on' THEN
        RETURN NEW;
    END IF;

    -- Extract transaction-scoped epoch set by the backend driver
    v_req_epoch_str := current_setting('gtst.writer_epoch', true);
    
    -- If the client did not provide an epoch:
    IF v_req_epoch_str IS NULL OR v_req_epoch_str = '' THEN
        -- Only reject if database is configured in strict ENFORCED mode
        IF EXISTS (SELECT 1 FROM public.database_writer_fence WHERE fence_key = 'exam_writer_fence' AND status = 'ENFORCED') THEN
            RAISE EXCEPTION 'DATABASE_FENCING_REJECTED: Missing transaction-scoped gtst.writer_epoch. Direct unfenced writes are forbidden.'
                USING ERRCODE = '55000';
        END IF;
        RETURN NEW;
    END IF;

    v_req_epoch := v_req_epoch_str::bigint;
    v_req_token := current_setting('gtst.fencing_token', true);

    -- Query authoritative fence watermark
    SELECT max_epoch INTO v_max_epoch
    FROM public.database_writer_fence
    WHERE fence_key = 'exam_writer_fence'
    FOR UPDATE;

    IF NOT FOUND THEN
        INSERT INTO public.database_writer_fence (fence_key, max_epoch, active_token, status)
        VALUES ('exam_writer_fence', v_req_epoch, v_req_token, 'ACTIVE');
        RETURN NEW;
    END IF;

    -- REJECT STALE WRITES: If the request epoch is older than the watermark, reject!
    IF v_req_epoch < v_max_epoch THEN
        RAISE EXCEPTION 'DATABASE_FENCING_REJECTED: Stale epoch %. Highest authorized epoch is %.',
            v_req_epoch, v_max_epoch
            USING ERRCODE = '55000';
    END IF;

    -- If caller carries a newer epoch, advance the watermark
    IF v_req_epoch > v_max_epoch THEN
        UPDATE public.database_writer_fence
        SET max_epoch = v_req_epoch,
            active_token = v_req_token,
            updated_at = now()
        WHERE fence_key = 'exam_writer_fence';
    END IF;

    RETURN NEW;
END;
$$;

-- 3. Attach Fencing Triggers to Mutation Tables
DROP TRIGGER IF EXISTS trg_fence_exam_answers ON public.exam_answers;
CREATE TRIGGER trg_fence_exam_answers
    BEFORE INSERT OR UPDATE ON public.exam_answers
    FOR EACH ROW EXECUTE FUNCTION public.enforce_writer_fence();

DROP TRIGGER IF EXISTS trg_fence_exam_sessions ON public.exam_sessions;
CREATE TRIGGER trg_fence_exam_sessions
    BEFORE INSERT OR UPDATE ON public.exam_sessions
    FOR EACH ROW EXECUTE FUNCTION public.enforce_writer_fence();

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_tables WHERE schemaname = 'public' AND tablename = 'student_device_leases') THEN
        DROP TRIGGER IF EXISTS trg_fence_device_leases ON public.student_device_leases;
        CREATE TRIGGER trg_fence_device_leases
            BEFORE INSERT OR UPDATE ON public.student_device_leases
            FOR EACH ROW EXECUTE FUNCTION public.enforce_writer_fence();
    END IF;

    IF EXISTS (SELECT FROM pg_tables WHERE schemaname = 'public' AND tablename = 'proctoring_violations') THEN
        DROP TRIGGER IF EXISTS trg_fence_proctoring_violations ON public.proctoring_violations;
        CREATE TRIGGER trg_fence_proctoring_violations
            BEFORE INSERT OR UPDATE ON public.proctoring_violations
            FOR EACH ROW EXECUTE FUNCTION public.enforce_writer_fence();
    END IF;
END $$;
