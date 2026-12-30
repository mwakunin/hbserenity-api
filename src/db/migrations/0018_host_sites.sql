CREATE TABLE "host_addresses" (
	"subdomain" text PRIMARY KEY NOT NULL,
	"host_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "subscription_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"host_id" uuid NOT NULL,
	"phone_number" text NOT NULL,
	"months" integer NOT NULL,
	"amount_cents" integer NOT NULL,
	"status" "payment_status" DEFAULT 'pending' NOT NULL,
	"callback_token" text NOT NULL,
	"checkout_request_id" text,
	"merchant_request_id" text,
	"mpesa_receipt_number" text,
	"result_code" integer,
	"result_desc" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subscription_payments_callback_token_unique" UNIQUE("callback_token"),
	CONSTRAINT "subscription_payments_checkout_request_id_unique" UNIQUE("checkout_request_id"),
	CONSTRAINT "subscription_payments_amount_whole" CHECK ("subscription_payments"."amount_cents" % 100 = 0 AND "subscription_payments"."amount_cents" >= 0),
	CONSTRAINT "subscription_payments_months_range" CHECK ("subscription_payments"."months" BETWEEN 1 AND 12)
);
--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "logo_url" text;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "logo_file_id" text;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "brand_colour" text;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "paid_until" date;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "billing_notice" text;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "mpesa_till" text;--> statement-breakpoint
ALTER TABLE "host_addresses" ADD CONSTRAINT "host_addresses_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_payments" ADD CONSTRAINT "subscription_payments_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "host_addresses_host_idx" ON "host_addresses" USING btree ("host_id");--> statement-breakpoint
CREATE INDEX "subscription_payments_host_idx" ON "subscription_payments" USING btree ("host_id");--> statement-breakpoint
CREATE UNIQUE INDEX "subscription_payments_one_pending_per_host" ON "subscription_payments" USING btree ("host_id") WHERE "subscription_payments"."status" = 'pending';--> statement-breakpoint
ALTER TABLE "hosts" ADD CONSTRAINT "hosts_mpesa_till_with_store" CHECK ("hosts"."mpesa_till" IS NULL OR "hosts"."mpesa_shortcode" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "hosts" ADD CONSTRAINT "hosts_logo_all_or_none" CHECK (("hosts"."logo_url" IS NULL) = ("hosts"."logo_file_id" IS NULL));--> statement-breakpoint
ALTER TABLE "hosts" ADD CONSTRAINT "hosts_brand_colour_is_hex" CHECK ("hosts"."brand_colour" IS NULL OR "hosts"."brand_colour" ~ '^#[0-9a-f]{6}$');--> statement-breakpoint

-- What follows is written by hand: drizzle-kit does not generate it.

-- Records each address a host is given, and refuses one that another host has
-- or used to have.
--
-- In the database because the rule spans two tables, and a check in the code
-- would miss two people claiming a name at the same moment. ON CONFLICT waits
-- for the other one to finish, so the read after it sees who won. The refusal
-- is an ordinary unique violation, which callers already turn into a 409.
CREATE FUNCTION remember_host_address() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  INSERT INTO "host_addresses" ("subdomain", "host_id")
    VALUES (NEW."subdomain", NEW."id")
    ON CONFLICT ("subdomain") DO NOTHING;

  IF NOT EXISTS (
    SELECT 1 FROM "host_addresses"
    WHERE "subdomain" = NEW."subdomain" AND "host_id" = NEW."id"
  ) THEN
    RAISE EXCEPTION 'The address % belongs to another host', NEW."subdomain"
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'host_addresses_pkey';
  END IF;

  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "hosts_remember_address"
  AFTER INSERT OR UPDATE OF "subdomain" ON "hosts"
  FOR EACH ROW EXECUTE FUNCTION remember_host_address();
--> statement-breakpoint

-- The hosts already here have the one address they started with.
INSERT INTO "host_addresses" ("subdomain", "host_id") SELECT "subdomain", "id" FROM "hosts";
--> statement-breakpoint

ALTER TABLE "host_addresses" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "host_addresses" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "host_addresses"
  FOR ALL
  USING ("host_id" = app_current_host())
  WITH CHECK ("host_id" = app_current_host());
--> statement-breakpoint

ALTER TABLE "subscription_payments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "subscription_payments" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "subscription_payments"
  FOR ALL
  USING ("host_id" = app_current_host())
  WITH CHECK ("host_id" = app_current_host());
--> statement-breakpoint

-- Both are for a host to look at and not to change. A host who could write
-- these could take another's old address, or record a payment never made.
GRANT SELECT ON "host_addresses" TO rentals_app;
--> statement-breakpoint
-- Without `callback_token`: only Safaricom is given that.
GRANT SELECT (
  "id", "host_id", "phone_number", "months", "amount_cents", "status",
  "mpesa_receipt_number", "result_desc", "created_at", "updated_at"
) ON "subscription_payments" TO rentals_app;
--> statement-breakpoint

-- Added to what a host may change about themselves (0017). `subdomain`,
-- `status`, `paid_until` and `billing_notice` stay out.
GRANT UPDATE ("logo_url", "logo_file_id", "brand_colour", "mpesa_till") ON "hosts" TO rentals_app;
