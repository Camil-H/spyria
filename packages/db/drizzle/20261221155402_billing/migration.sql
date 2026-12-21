CREATE TABLE "billing_customers" (
	"workspace_id" text PRIMARY KEY,
	"provider_customer_id" text NOT NULL UNIQUE,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "billing_events" (
	"workspace_id" text NOT NULL,
	"provider_event_id" text PRIMARY KEY,
	"type" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "billing_invoices" (
	"workspace_id" text NOT NULL,
	"provider_invoice_id" text PRIMARY KEY,
	"status" text NOT NULL,
	"amount_due" integer NOT NULL,
	"currency" text NOT NULL,
	"first_failed_at" timestamp with time zone,
	"paid_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seat_purchases" (
	"workspace_id" text,
	"id" text,
	"member_id" text,
	"purchased_by" text NOT NULL,
	"seats" integer NOT NULL,
	"subscription_id" text NOT NULL,
	"seats_after" integer NOT NULL,
	"purchased_at" timestamp with time zone NOT NULL,
	"prorated_from" timestamp with time zone NOT NULL,
	"sent_at" timestamp with time zone,
	"dismissed_at" timestamp with time zone,
	CONSTRAINT "seat_purchases_pkey" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "seat_purchases_seats" CHECK ("seats" > 0 and "seats_after" >= "seats")
);
--> statement-breakpoint
CREATE TABLE "trial_claims" (
	"workspace_id" text PRIMARY KEY,
	"claimed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "team_trial_claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "subscription_status" text;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "billing_interval" text;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "provider_subscription_id" text;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "trial_ends_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "current_period_start" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "current_period_end" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "seats_paid" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "seats_at_renewal" integer;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "grace_ends_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "fell_to_starter_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "billing_events_workspace_id_received_at_index" ON "billing_events" ("workspace_id","received_at");--> statement-breakpoint
CREATE INDEX "billing_invoices_workspace_id_updated_at_index" ON "billing_invoices" ("workspace_id","updated_at");--> statement-breakpoint
CREATE INDEX "seat_purchases_unsent" ON "seat_purchases" ("workspace_id","purchased_at") WHERE "sent_at" is null;--> statement-breakpoint
CREATE INDEX "seat_purchases_undismissed" ON "seat_purchases" ("workspace_id","purchased_at") WHERE "dismissed_at" is null;--> statement-breakpoint
ALTER TABLE "billing_customers" ADD CONSTRAINT "billing_customers_workspace_id_workspaces_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("workspace_id");--> statement-breakpoint
ALTER TABLE "billing_events" ADD CONSTRAINT "billing_events_workspace_id_workspaces_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("workspace_id");--> statement-breakpoint
ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_workspace_id_workspaces_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("workspace_id");--> statement-breakpoint
ALTER TABLE "seat_purchases" ADD CONSTRAINT "seat_purchases_workspace_id_workspaces_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("workspace_id");--> statement-breakpoint
ALTER TABLE "trial_claims" ADD CONSTRAINT "trial_claims_workspace_id_workspaces_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("workspace_id");--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD CONSTRAINT "workspace_plans_subscription_status" CHECK ("subscription_status" is null or "subscription_status" in ('trialing', 'active', 'past_due', 'canceled'));--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD CONSTRAINT "workspace_plans_billing_interval" CHECK ("billing_interval" is null or "billing_interval" in ('month', 'year'));--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD CONSTRAINT "workspace_plans_seats" CHECK ("seats_paid" >= 0 and ("seats_at_renewal" is null or "seats_at_renewal" >= 0));--> statement-breakpoint
INSERT INTO "workspace_role_permissions" ("workspace_id", "role_id", "permission")
SELECT "workspace_id", 'admin', 'billing.manage' FROM "workspace_roles" WHERE "id" = 'admin'
ON CONFLICT DO NOTHING;
--> statement-breakpoint
ALTER PUBLICATION "spyria_zero" DROP TABLE "users";--> statement-breakpoint
ALTER PUBLICATION "spyria_zero" ADD TABLE "users" ("id", "email");
