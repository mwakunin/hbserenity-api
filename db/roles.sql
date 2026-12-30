-- The two unprivileged roles the application connects as.
--
--   rentals_app   serves every request that acts for a host. Subject to
--                 row-level security.
--   rentals_auth  Better Auth's alone: the only role that can read sessions,
--                 password hashes and verification tokens. It holds nothing on
--                 the hosts' tables.
--
-- Why this exists at all: Postgres row-level security is bypassed outright by
-- a SUPERUSER, and the local Docker role `rentals` is one. If the app connected
-- as `rentals`, every policy would be silently inert and one host could read
-- another's guests with nothing to show for it. `FORCE ROW LEVEL SECURITY`
-- closes the table-owner half of that; only connecting as a different,
-- unprivileged role closes the superuser half.
--
-- Why the auth role is separate: identity is global (one person may stay with
-- two hosts), so the login tables carry no tenant policies, and whichever role
-- can read them can read everybody's sessions. Keeping them out of the role
-- the handlers run as means a bug in one handler cannot reach a session token.
--
-- NOBYPASSRLS and NOSUPERUSER are already the defaults. They are stated so a
-- future edit has to actively remove them.
--
-- Run once per database, as a superuser. Running it again changes nothing:
--
--   local dev   ./dev.sh runs it every time, and docker-compose mounts it into
--               /docker-entrypoint-initdb.d for a new volume
--   CI          an explicit psql step (.github/workflows/ci.yml)
--   Neon        psql "$ADMIN_URL" -f db/roles.sql
--
-- The passwords here are for local development. Production must set its own:
--   ALTER ROLE rentals_app PASSWORD '...';
--   ALTER ROLE rentals_auth PASSWORD '...';
-- env.ts refuses to boot in production with these ones.
--
-- DATABASE_URL, the owner connection, needs a role that is a SUPERUSER or holds
-- BYPASSRLS: FORCE subjects even a table's owner to the policies, so without it
-- the operator's pages would list no hosts. On Neon, provision it from
-- `neon_superuser`; elsewhere `ALTER ROLE <owner> BYPASSRLS`. rls.test.ts
-- asserts this.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rentals_app') THEN
    CREATE ROLE rentals_app
      LOGIN PASSWORD 'rentals_app'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rentals_auth') THEN
    CREATE ROLE rentals_auth
      LOGIN PASSWORD 'rentals_auth'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

-- Lets the roles reach the schema at all. Table privileges are granted by the
-- migration that writes the policies: a grant here would drift out of step.
GRANT USAGE ON SCHEMA public TO rentals_app, rentals_auth;
