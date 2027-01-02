-- Which reminder was sent is now kept per person. Not carried over from the host:
-- it does not say who was written to, and at worst somebody is told once more.
ALTER TABLE "memberships" ADD COLUMN "billing_notice" text;--> statement-breakpoint
ALTER TABLE "subscription_payments" ADD COLUMN "currency" text DEFAULT 'KES' NOT NULL;--> statement-breakpoint
ALTER TABLE "hosts" DROP COLUMN "billing_notice";--> statement-breakpoint

-- Written by hand. A host may see what they paid in, like the amount (0018).
GRANT SELECT ("currency") ON "subscription_payments" TO rentals_app;
