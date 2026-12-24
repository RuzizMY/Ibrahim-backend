-- Runs once, on the first start of an empty Postgres volume (docker-entrypoint-initdb.d).
-- The platform's tables live in schema `ibrahim` (DB_SCHEMA); drizzle-kit only sets the
-- search_path, so the schema must exist before the migrate job runs.
CREATE SCHEMA IF NOT EXISTS ibrahim;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS vector;
ALTER ROLE ibrahim SET search_path = ibrahim, public;
