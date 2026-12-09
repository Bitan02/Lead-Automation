-- Bootstrap: extensions, the tenant helper used by every RLS policy, and default grants.
-- Runs as `migrator` (database owner). btree_gist and citext are trusted extensions (PG13+).
CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS citext;
--> statement-breakpoint
-- NULL when app.org_id was never set in this transaction, so policies match no rows.
CREATE OR REPLACE FUNCTION current_org_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.org_id', true), '')::uuid $$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO app_user, app_system;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION current_org_id() TO app_user, app_system;
--> statement-breakpoint
-- Every table migrator creates from now on is usable by the app roles; RLS decides which rows.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user, app_system;
