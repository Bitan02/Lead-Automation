-- Production role setup. Run ONCE as the database admin your host gives you, with your own
-- strong passwords (never the dev ones from 00-roles.sql):
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 \
--     -v migrator_pw="'...'" -v app_user_pw="'...'" -v app_system_pw="'...'" \
--     -f packages/db/sql/production-roles.sql
--
-- Then point DATABASE_MIGRATOR_URL / DATABASE_URL / DATABASE_SYSTEM_URL at these roles. The admin
-- needs CREATEROLE (managed hosts' admin users normally have it). Re-running is safe.
SELECT format('CREATE ROLE migrator LOGIN PASSWORD %s', :'migrator_pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'migrator') \gexec
SELECT format('CREATE ROLE app_user LOGIN NOBYPASSRLS PASSWORD %s', :'app_user_pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') \gexec
SELECT format('CREATE ROLE app_system LOGIN NOBYPASSRLS PASSWORD %s', :'app_system_pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_system') \gexec

-- migrator owns the schema objects; the app roles only get what migrations grant them.
GRANT migrator TO CURRENT_USER;
SELECT format('ALTER DATABASE %I OWNER TO migrator', current_database()) \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO app_user, app_system', current_database()) \gexec
GRANT ALL ON SCHEMA public TO migrator;
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE EXTENSION IF NOT EXISTS citext;
