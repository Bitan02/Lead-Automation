#!/bin/sh
# Docker init: create the app database owned by `migrator`.
set -e
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<-SQL
  SELECT 'CREATE DATABASE leads OWNER migrator'
  WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'leads')\gexec
  GRANT CONNECT ON DATABASE leads TO app_user, app_system;
SQL
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname leads <<-SQL
  CREATE EXTENSION IF NOT EXISTS btree_gist;
  CREATE EXTENSION IF NOT EXISTS citext;
  GRANT ALL ON SCHEMA public TO migrator;
SQL
