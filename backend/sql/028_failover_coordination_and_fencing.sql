-- ============================================================================
-- Migration 028: Shared Authoritative Writer Fencing and Outbox Mirroring
--
-- Enables distributed single-writer coordination between AWS RDS and Supabase.
-- Persists writer epochs, fencing tokens, and leases in authoritative shared storage.
-- Provides cloud mirroring for outbox mutation journal events.
-- ============================================================================

-- 1. Writer Leases Table
CREATE TABLE IF NOT EXISTS public.database_writer_leases (
    lease_key VARCHAR(64) PRIMARY KEY,
    active_driver VARCHAR(32) NOT NULL DEFAULT 'rds',
    writer_epoch BIGINT NOT NULL DEFAULT 1,
    fencing_token VARCHAR(128) NOT NULL,
    holder_id VARCHAR(128) NOT NULL,
    acquired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    renewed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
    last_switch_reason TEXT
);

-- Index for expiration cleanup and monitoring
CREATE INDEX IF NOT EXISTS idx_writer_leases_expires_at ON public.database_writer_leases (expires_at);

-- 2. Cloud Outbox Mirror Table (Off-Instance Durability)
CREATE TABLE IF NOT EXISTS public.failover_outbox_mirror (
    id UUID PRIMARY KEY,
    timestamp TIMESTAMPTZ NOT NULL DEFAULT now(),
    epoch BIGINT NOT NULL,
    driver VARCHAR(32) NOT NULL,
    table_name VARCHAR(128),
    op VARCHAR(32) NOT NULL,
    rpc_name VARCHAR(128),
    payload JSONB NOT NULL,
    state VARCHAR(32) NOT NULL DEFAULT 'PENDING',
    replayed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_failover_outbox_state ON public.failover_outbox_mirror (state) WHERE state = 'PENDING';

-- 3. Atomic Lease Acquisition Function
CREATE OR REPLACE FUNCTION public.acquire_writer_lease(
    p_lease_key VARCHAR(64),
    p_holder_id VARCHAR(128),
    p_ttl_seconds INT DEFAULT 10,
    p_initial_driver VARCHAR(32) DEFAULT 'rds'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_lease RECORD;
    v_new_token VARCHAR(128);
    v_new_epoch BIGINT;
    v_expires_at TIMESTAMPTZ;
BEGIN
    v_new_token := gen_random_uuid()::text;
    v_expires_at := now() + (p_ttl_seconds || ' seconds')::interval;

    -- Lock row for update
    SELECT * INTO v_lease FROM public.database_writer_leases WHERE lease_key = p_lease_key FOR UPDATE;

    IF NOT FOUND THEN
        -- Initial bootstrap
        INSERT INTO public.database_writer_leases (
            lease_key, active_driver, writer_epoch, fencing_token,
            holder_id, acquired_at, renewed_at, expires_at, status
        ) VALUES (
            p_lease_key, p_initial_driver, 1, v_new_token,
            p_holder_id, now(), now(), v_expires_at, 'ACTIVE'
        );

        RETURN jsonb_build_object(
            'acquired', true,
            'lease_key', p_lease_key,
            'active_driver', p_initial_driver,
            'writer_epoch', 1,
            'fencing_token', v_new_token,
            'holder_id', p_holder_id,
            'expires_at', v_expires_at
        );
    END IF;

    -- Check if current holder renewing or expired lease being claimed
    IF v_lease.holder_id = p_holder_id OR v_lease.expires_at < now() OR v_lease.status != 'ACTIVE' THEN
        -- If taking over an expired lease held by someone else, bump epoch
        IF v_lease.holder_id != p_holder_id THEN
            v_new_epoch := v_lease.writer_epoch + 1;
        ELSE
            v_new_epoch := v_lease.writer_epoch;
        END IF;

        UPDATE public.database_writer_leases
        SET holder_id = p_holder_id,
            writer_epoch = v_new_epoch,
            fencing_token = v_new_token,
            renewed_at = now(),
            expires_at = v_expires_at,
            status = 'ACTIVE'
        WHERE lease_key = p_lease_key;

        RETURN jsonb_build_object(
            'acquired', true,
            'lease_key', p_lease_key,
            'active_driver', v_lease.active_driver,
            'writer_epoch', v_new_epoch,
            'fencing_token', v_new_token,
            'holder_id', p_holder_id,
            'expires_at', v_expires_at
        );
    END IF;

    -- Held by another active process
    RETURN jsonb_build_object(
        'acquired', false,
        'lease_key', p_lease_key,
        'active_driver', v_lease.active_driver,
        'writer_epoch', v_lease.writer_epoch,
        'holder_id', v_lease.holder_id,
        'expires_at', v_lease.expires_at
    );
END;
$$;

-- 4. Atomic Lease Renewal Function
CREATE OR REPLACE FUNCTION public.renew_writer_lease(
    p_lease_key VARCHAR(64),
    p_holder_id VARCHAR(128),
    p_fencing_token VARCHAR(128),
    p_ttl_seconds INT DEFAULT 10
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_updated INT;
    v_expires_at TIMESTAMPTZ;
BEGIN
    v_expires_at := now() + (p_ttl_seconds || ' seconds')::interval;

    UPDATE public.database_writer_leases
    SET renewed_at = now(),
        expires_at = v_expires_at
    WHERE lease_key = p_lease_key
      AND holder_id = p_holder_id
      AND fencing_token = p_fencing_token
      AND expires_at >= now()
      AND status = 'ACTIVE';

    GET DIAGNOSTICS v_updated = ROW_COUNT;

    IF v_updated > 0 THEN
        RETURN jsonb_build_object('renewed', true, 'expires_at', v_expires_at);
    ELSE
        RETURN jsonb_build_object('renewed', false);
    END IF;
END;
$$;

-- 5. Atomic Driver Switching (Failover / Recovery) Function
CREATE OR REPLACE FUNCTION public.switch_writer_lease(
    p_lease_key VARCHAR(64),
    p_holder_id VARCHAR(128),
    p_fencing_token VARCHAR(128),
    p_target_driver VARCHAR(32),
    p_reason TEXT,
    p_ttl_seconds INT DEFAULT 10
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_lease RECORD;
    v_new_token VARCHAR(128);
    v_new_epoch BIGINT;
    v_expires_at TIMESTAMPTZ;
BEGIN
    v_new_token := gen_random_uuid()::text;
    v_expires_at := now() + (p_ttl_seconds || ' seconds')::interval;

    SELECT * INTO v_lease FROM public.database_writer_leases WHERE lease_key = p_lease_key FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'Lease not found');
    END IF;

    -- Validate caller is the legitimate holder with valid fencing token
    IF v_lease.holder_id != p_holder_id OR v_lease.fencing_token != p_fencing_token OR v_lease.expires_at < now() THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Fencing token or lease expired/invalid',
            'current_holder', v_lease.holder_id,
            'current_epoch', v_lease.writer_epoch
        );
    END IF;

    v_new_epoch := v_lease.writer_epoch + 1;

    UPDATE public.database_writer_leases
    SET active_driver = p_target_driver,
        writer_epoch = v_new_epoch,
        fencing_token = v_new_token,
        last_switch_reason = p_reason,
        renewed_at = now(),
        expires_at = v_expires_at
    WHERE lease_key = p_lease_key;

    RETURN jsonb_build_object(
        'success', true,
        'lease_key', p_lease_key,
        'active_driver', p_target_driver,
        'writer_epoch', v_new_epoch,
        'fencing_token', v_new_token,
        'expires_at', v_expires_at
    );
END;
$$;

