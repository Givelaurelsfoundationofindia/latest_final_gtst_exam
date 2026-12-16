-- Rollback 028: Shared Authoritative Writer Fencing and Outbox Mirroring

DROP FUNCTION IF EXISTS public.switch_writer_lease(VARCHAR, VARCHAR, VARCHAR, VARCHAR, TEXT, INT);
DROP FUNCTION IF EXISTS public.renew_writer_lease(VARCHAR, VARCHAR, VARCHAR, INT);
DROP FUNCTION IF EXISTS public.acquire_writer_lease(VARCHAR, VARCHAR, INT, VARCHAR);
DROP TABLE IF EXISTS public.failover_outbox_mirror;
DROP TABLE IF EXISTS public.database_writer_leases;

