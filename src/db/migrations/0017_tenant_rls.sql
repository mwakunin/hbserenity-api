-- Row-level security for the hosts' tables.
--
-- A `WHERE host_id = ...` in every query is a convention, and a convention
-- fails by one forgotten clause: silently, and looking exactly like correct
-- code until one host sees another's guests. Here Postgres does the refusing.
--
-- Three things have to be true for this to be real:
--
--   1. The policies exist                       (this file)
--   2. They apply to the table's owner as well  (FORCE, below)
--   3. The app does not connect as a superuser  (db/roles.sql + APP_DATABASE_URL)
--
-- Miss any one and the other two still look right in `pg_policies`.
-- src/db/rls.test.ts has a test for each.

-- The host of the current transaction, or NULL if none was set.
--
-- NULLIF guards the empty string: a setting that was assigned and then rolled
-- back reads as '' rather than NULL, and ''::uuid raises. A NULL here makes
-- every comparison NULL, which is not TRUE, so forgetting to choose a host
-- yields no rows and never everything.
CREATE FUNCTION app_current_host() RETURNS uuid
  LANGUAGE sql
  STABLE
  AS $$ SELECT NULLIF(current_setting('app.host_id', true), '')::uuid $$;
--> statement-breakpoint

-- `hosts` is scoped by its own key: a host reads its own row and no other.
-- WITH CHECK matters as much as USING. Without it a handler could still write a
-- row into another host's business, which is the more damaging direction.
ALTER TABLE "hosts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "hosts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "hosts"
  FOR ALL
  USING ("id" = app_current_host())
  WITH CHECK ("id" = app_current_host());
--> statement-breakpoint

ALTER TABLE "memberships" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "memberships" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "memberships"
  FOR ALL
  USING ("host_id" = app_current_host())
  WITH CHECK ("host_id" = app_current_host());
--> statement-breakpoint

ALTER TABLE "amenities" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "amenities" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "amenities"
  FOR ALL
  USING ("host_id" = app_current_host())
  WITH CHECK ("host_id" = app_current_host());
--> statement-breakpoint

ALTER TABLE "properties" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "properties" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "properties"
  FOR ALL
  USING ("host_id" = app_current_host())
  WITH CHECK ("host_id" = app_current_host());
--> statement-breakpoint

ALTER TABLE "property_images" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "property_images" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "property_images"
  FOR ALL
  USING ("host_id" = app_current_host())
  WITH CHECK ("host_id" = app_current_host());
--> statement-breakpoint

ALTER TABLE "property_blackouts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "property_blackouts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "property_blackouts"
  FOR ALL
  USING ("host_id" = app_current_host())
  WITH CHECK ("host_id" = app_current_host());
--> statement-breakpoint

ALTER TABLE "property_rate_overrides" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "property_rate_overrides" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "property_rate_overrides"
  FOR ALL
  USING ("host_id" = app_current_host())
  WITH CHECK ("host_id" = app_current_host());
--> statement-breakpoint

ALTER TABLE "property_amenities" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "property_amenities" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "property_amenities"
  FOR ALL
  USING ("host_id" = app_current_host())
  WITH CHECK ("host_id" = app_current_host());
--> statement-breakpoint

ALTER TABLE "bookings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bookings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "bookings"
  FOR ALL
  USING ("host_id" = app_current_host())
  WITH CHECK ("host_id" = app_current_host());
--> statement-breakpoint

ALTER TABLE "payments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payments" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payments"
  FOR ALL
  USING ("host_id" = app_current_host())
  WITH CHECK ("host_id" = app_current_host());
--> statement-breakpoint

ALTER TABLE "refunds" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "refunds" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "refunds"
  FOR ALL
  USING ("host_id" = app_current_host())
  WITH CHECK ("host_id" = app_current_host());
--> statement-breakpoint

ALTER TABLE "reviews" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "reviews" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "reviews"
  FOR ALL
  USING ("host_id" = app_current_host())
  WITH CHECK ("host_id" = app_current_host());
--> statement-breakpoint

-- Privileges for the role that serves hosts. Listed one by one, with no default
-- privileges, so a new table is unreachable until somebody decides about it.
GRANT SELECT, INSERT, UPDATE ON
  "memberships", "amenities", "properties", "property_images",
  "property_blackouts", "property_rate_overrides", "property_amenities",
  "bookings", "payments", "refunds", "reviews"
  TO rentals_app;
--> statement-breakpoint

-- DELETE only where deleting is an ordinary edit. Bookings, payments, refunds
-- and reviews are records, so even a bug cannot remove one.
GRANT DELETE ON
  "properties", "property_images", "property_blackouts",
  "property_rate_overrides", "property_amenities"
  TO rentals_app;
--> statement-breakpoint

-- A host edits their own details, never their own status or address: a
-- suspended host must not be able to lift the suspension.
GRANT SELECT ON "hosts" TO rentals_app;
--> statement-breakpoint
GRANT UPDATE (
  "name", "phone", "email",
  "mpesa_shortcode", "mpesa_credentials", "mpesa_callback_token",
  "updated_at"
) ON "hosts" TO rentals_app;
--> statement-breakpoint

-- Enough of an account to name a guest and write to them. Not `role`, and
-- nothing at all on sessions, password hashes or verification tokens.
GRANT SELECT (
  "id", "name", "email", "email_verified", "phone_number", "phone_number_verified"
) ON "user" TO rentals_app;
--> statement-breakpoint

-- Better Auth's own tables, and only those.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  "user", "session", "account", "verification"
  TO rentals_auth;
