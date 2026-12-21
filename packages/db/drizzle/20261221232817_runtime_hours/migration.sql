CREATE TABLE "runtime_usage_reports" (
	"workspace_id" text,
	"day" timestamp with time zone,
	"size" text,
	"seconds" integer NOT NULL,
	"reported_at" timestamp with time zone NOT NULL,
	"sent_at" timestamp with time zone,
	CONSTRAINT "runtime_usage_reports_pkey" PRIMARY KEY("workspace_id","day","size"),
	CONSTRAINT "runtime_usage_reports_size" CHECK ("size" in ('small', 'medium', 'large')),
	CONSTRAINT "runtime_usage_reports_seconds" CHECK ("seconds" >= 0)
);
--> statement-breakpoint
ALTER TABLE "created_host_periods" ADD COLUMN "plan" text;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "runtime_offer" jsonb;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "runtime_limit" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "runtime_limit_amount" integer;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "usage_subscription_id" text;--> statement-breakpoint
ALTER TABLE "runtime_usage_reports" ADD CONSTRAINT "runtime_usage_reports_workspace_id_workspaces_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("workspace_id");--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD CONSTRAINT "workspace_plans_runtime_limit" CHECK ("runtime_limit" in ('default', 'amount', 'none') and ("runtime_limit" = 'amount') = ("runtime_limit_amount" is not null) and ("runtime_limit_amount" is null or "runtime_limit_amount" >= 0));--> statement-breakpoint
UPDATE "created_host_periods" SET "plan" = "workspace_plans"."plan" FROM "workspace_plans" WHERE "workspace_plans"."workspace_id" = "created_host_periods"."workspace_id";