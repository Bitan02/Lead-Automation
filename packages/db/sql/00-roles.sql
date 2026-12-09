-- Database roles. Runs once per cluster (Docker init, Testcontainers, or by hand in production).
-- Passwords here are LOCAL DEV ONLY; production sets its own (see docs/RUNBOOK.md).
--
--   migrator    owns every table; runs migrations and seed. Not used by the apps at runtime.
--   app_user    used by api + worker for tenant-scoped work. Row-level security always applies.
--   app_system  used only for cross-tenant scans (outbox relay, scheduler sweep, inbound routing).
--               Gets an explicit permissive policy instead of BYPASSRLS, which works on managed
--               Postgres hosts that don't let you grant BYPASSRLS.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'migrator') THEN
    CREATE ROLE migrator LOGIN PASSWORD 'migrator';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    CREATE ROLE app_user LOGIN PASSWORD 'app_user' NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_system') THEN
    CREATE ROLE app_system LOGIN PASSWORD 'app_system' NOBYPASSRLS;
  END IF;
END
$$;
