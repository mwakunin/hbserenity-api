-- One installation, many hosts.
--
-- Drafted by drizzle-kit, then reordered and extended by hand, because the
-- draft could only run on an empty database: it added NOT NULL columns to
-- tables with rows in them, and composite foreign keys before the unique
-- constraints they point at.
--
-- What was there before belonged to one business, so it all moves to one host,
-- "Homes by Serenity" at the subdomain `serenity`, and whoever was an admin
-- runs it. Its M-Pesa keys used to come from the environment and do not carry
-- over: an admin enters them on the settings page before guests can pay again.

CREATE TABLE "hosts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"subdomain" text NOT NULL,
	"phone" text,
	"email" text,
	"status" text DEFAULT 'trial' NOT NULL,
	"mpesa_shortcode" text,
	"mpesa_credentials" text,
	"mpesa_callback_token" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hosts_subdomain_unique" UNIQUE("subdomain"),
	CONSTRAINT "hosts_mpesa_callback_token_unique" UNIQUE("mpesa_callback_token"),
	CONSTRAINT "hosts_status_known" CHECK ("hosts"."status" IN ('trial', 'active', 'suspended')),
	CONSTRAINT "hosts_name_not_blank" CHECK (length(trim("hosts"."name")) > 0),
	CONSTRAINT "hosts_mpesa_all_or_none" CHECK (("hosts"."mpesa_shortcode" IS NULL) = ("hosts"."mpesa_credentials" IS NULL)
        AND ("hosts"."mpesa_shortcode" IS NULL) = ("hosts"."mpesa_callback_token" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "memberships" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"host_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"role" text NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memberships_user_host_role_key" UNIQUE("user_id","host_id","role"),
	CONSTRAINT "memberships_role_known" CHECK ("memberships"."role" IN ('admin'))
);
--> statement-breakpoint

-- The old references, which know nothing of hosts.
ALTER TABLE "amenities" DROP CONSTRAINT "amenities_name_unique";
--> statement-breakpoint
ALTER TABLE "bookings" DROP CONSTRAINT "bookings_property_id_properties_id_fk";
--> statement-breakpoint
ALTER TABLE "payments" DROP CONSTRAINT "payments_booking_id_bookings_id_fk";
--> statement-breakpoint
ALTER TABLE "properties" DROP CONSTRAINT "properties_host_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "property_amenities" DROP CONSTRAINT "property_amenities_property_id_properties_id_fk";
--> statement-breakpoint
ALTER TABLE "property_amenities" DROP CONSTRAINT "property_amenities_amenity_id_amenities_id_fk";
--> statement-breakpoint
ALTER TABLE "property_blackouts" DROP CONSTRAINT "property_blackouts_property_id_properties_id_fk";
--> statement-breakpoint
ALTER TABLE "property_images" DROP CONSTRAINT "property_images_property_id_properties_id_fk";
--> statement-breakpoint
ALTER TABLE "property_rate_overrides" DROP CONSTRAINT "property_rate_overrides_property_id_properties_id_fk";
--> statement-breakpoint
ALTER TABLE "refunds" DROP CONSTRAINT "refunds_payment_id_payments_id_fk";
--> statement-breakpoint
ALTER TABLE "reviews" DROP CONSTRAINT "reviews_booking_id_bookings_id_fk";
--> statement-breakpoint
ALTER TABLE "reviews" DROP CONSTRAINT "reviews_property_id_properties_id_fk";
--> statement-breakpoint
DROP INDEX "properties_host_idx";
--> statement-breakpoint

-- `properties.host_id` was the id of the person who typed the listing in. It
-- becomes the business that owns it.
ALTER TABLE "properties" DROP COLUMN "host_id";
--> statement-breakpoint
ALTER TABLE "properties" ADD COLUMN "host_id" uuid;
--> statement-breakpoint
ALTER TABLE "amenities" ADD COLUMN "host_id" uuid;
--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "host_id" uuid;
--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "host_id" uuid;
--> statement-breakpoint
ALTER TABLE "property_amenities" ADD COLUMN "host_id" uuid;
--> statement-breakpoint
ALTER TABLE "property_blackouts" ADD COLUMN "host_id" uuid;
--> statement-breakpoint
ALTER TABLE "property_images" ADD COLUMN "host_id" uuid;
--> statement-breakpoint
ALTER TABLE "property_rate_overrides" ADD COLUMN "host_id" uuid;
--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "host_id" uuid;
--> statement-breakpoint
ALTER TABLE "reviews" ADD COLUMN "host_id" uuid;
--> statement-breakpoint

-- Existing rows, parents first.
--
-- Only `admin` accounts become administrators of the first host. The old `host`
-- role could do no more than a guest, so whoever had it is not handed the
-- payments and refunds of a business here: an administrator can add them.
DO $$
DECLARE
  first_host uuid;
BEGIN
  IF EXISTS (SELECT 1 FROM "properties")
     OR EXISTS (SELECT 1 FROM "user" WHERE "role" = 'admin') THEN
    INSERT INTO "hosts" ("name", "subdomain", "status")
      VALUES ('Homes by Serenity', 'serenity', 'active')
      RETURNING "id" INTO first_host;

    INSERT INTO "memberships" ("host_id", "user_id", "role")
      SELECT first_host, "id", 'admin' FROM "user" WHERE "role" = 'admin';

    UPDATE "properties" SET "host_id" = first_host;
    UPDATE "amenities" SET "host_id" = first_host;
  ELSE
    -- A new installation. The rows 0015 added belong to nobody, and each host
    -- is given their own list when they join.
    DELETE FROM "amenities";
  END IF;
END
$$;
--> statement-breakpoint
UPDATE "property_images" c SET "host_id" = p."host_id" FROM "properties" p WHERE p."id" = c."property_id";
--> statement-breakpoint
UPDATE "property_blackouts" c SET "host_id" = p."host_id" FROM "properties" p WHERE p."id" = c."property_id";
--> statement-breakpoint
UPDATE "property_rate_overrides" c SET "host_id" = p."host_id" FROM "properties" p WHERE p."id" = c."property_id";
--> statement-breakpoint
UPDATE "property_amenities" c SET "host_id" = p."host_id" FROM "properties" p WHERE p."id" = c."property_id";
--> statement-breakpoint
UPDATE "bookings" c SET "host_id" = p."host_id" FROM "properties" p WHERE p."id" = c."property_id";
--> statement-breakpoint
UPDATE "payments" c SET "host_id" = b."host_id" FROM "bookings" b WHERE b."id" = c."booking_id";
--> statement-breakpoint
UPDATE "refunds" c SET "host_id" = y."host_id" FROM "payments" y WHERE y."id" = c."payment_id";
--> statement-breakpoint
UPDATE "reviews" c SET "host_id" = b."host_id" FROM "bookings" b WHERE b."id" = c."booking_id";
--> statement-breakpoint

-- Running a host's business is a membership now. `user.role` only says who
-- operates the platform, and nobody is given that by a migration.
ALTER TABLE "user" ALTER COLUMN "role" SET DEFAULT 'user';
--> statement-breakpoint
UPDATE "user" SET "role" = 'user' WHERE "role" <> 'user';
--> statement-breakpoint

ALTER TABLE "properties" ALTER COLUMN "host_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "amenities" ALTER COLUMN "host_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "bookings" ALTER COLUMN "host_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "payments" ALTER COLUMN "host_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "property_amenities" ALTER COLUMN "host_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "property_blackouts" ALTER COLUMN "host_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "property_images" ALTER COLUMN "host_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "property_rate_overrides" ALTER COLUMN "host_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "refunds" ALTER COLUMN "host_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "reviews" ALTER COLUMN "host_id" SET NOT NULL;
--> statement-breakpoint

-- The pairs first, then the references to them.
ALTER TABLE "amenities" ADD CONSTRAINT "amenities_host_id_id_key" UNIQUE("host_id","id");
--> statement-breakpoint
ALTER TABLE "amenities" ADD CONSTRAINT "amenities_host_name_key" UNIQUE("host_id","name");
--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_host_id_id_key" UNIQUE("host_id","id");
--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_host_id_id_key" UNIQUE("host_id","id");
--> statement-breakpoint
ALTER TABLE "properties" ADD CONSTRAINT "properties_host_id_id_key" UNIQUE("host_id","id");
--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "amenities" ADD CONSTRAINT "amenities_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_property_fk" FOREIGN KEY ("host_id","property_id") REFERENCES "public"."properties"("host_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_booking_fk" FOREIGN KEY ("host_id","booking_id") REFERENCES "public"."bookings"("host_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "properties" ADD CONSTRAINT "properties_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "property_amenities" ADD CONSTRAINT "property_amenities_property_fk" FOREIGN KEY ("host_id","property_id") REFERENCES "public"."properties"("host_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "property_amenities" ADD CONSTRAINT "property_amenities_amenity_fk" FOREIGN KEY ("host_id","amenity_id") REFERENCES "public"."amenities"("host_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "property_blackouts" ADD CONSTRAINT "property_blackouts_property_fk" FOREIGN KEY ("host_id","property_id") REFERENCES "public"."properties"("host_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "property_images" ADD CONSTRAINT "property_images_property_fk" FOREIGN KEY ("host_id","property_id") REFERENCES "public"."properties"("host_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "property_rate_overrides" ADD CONSTRAINT "property_rate_overrides_property_fk" FOREIGN KEY ("host_id","property_id") REFERENCES "public"."properties"("host_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_payment_fk" FOREIGN KEY ("host_id","payment_id") REFERENCES "public"."payments"("host_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_booking_fk" FOREIGN KEY ("host_id","booking_id") REFERENCES "public"."bookings"("host_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_property_fk" FOREIGN KEY ("host_id","property_id") REFERENCES "public"."properties"("host_id","id") ON DELETE cascade ON UPDATE no action;
