CREATE TABLE "runtime_usage_reports" (
	"workspace_id" text,
	"day" timestamp with time zone,
	"size" text,
	"seconds" integer NOT NULL,
	"reported_at" timestamp with time zone NOT NULL,
	"attempted_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	CONSTRAINT "runtime_usage_reports_pkey" PRIMARY KEY("workspace_id","day","size"),
	CONSTRAINT "runtime_usage_reports_size" CHECK ("size" in ('small', 'medium', 'large')),
	CONSTRAINT "runtime_usage_reports_seconds" CHECK ("seconds" >= 0)
);
--> statement-breakpoint
CREATE TABLE "workspace_plan_changes" (
	"workspace_id" text,
	"changed_at" timestamp with time zone,
	"plan" text NOT NULL,
	CONSTRAINT "workspace_plan_changes_pkey" PRIMARY KEY("workspace_id","changed_at"),
	CONSTRAINT "workspace_plan_changes_plan" CHECK ("plan" in ('starter', 'team', 'enterprise'))
);
--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "runtime_offer" jsonb;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "runtime_limit" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "runtime_limit_amount" integer;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "usage_subscription_id" text;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "is_usage_subscription_past_due" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD COLUMN "ended_usage_subscription_id" text;--> statement-breakpoint
ALTER TABLE "runtime_usage_reports" ADD CONSTRAINT "runtime_usage_reports_workspace_id_workspaces_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("workspace_id");--> statement-breakpoint
ALTER TABLE "workspace_plan_changes" ADD CONSTRAINT "workspace_plan_changes_OVOV1tuDmxTC_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("workspace_id");--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD CONSTRAINT "workspace_plans_runtime_limit" CHECK ("runtime_limit" in ('default', 'amount', 'none') and ("runtime_limit" = 'amount') = ("runtime_limit_amount" is not null) and ("runtime_limit_amount" is null or "runtime_limit_amount" >= 0));--> statement-breakpoint
INSERT INTO "workspace_plan_changes" ("workspace_id", "changed_at", "plan") SELECT "workspace_id", now(), "plan" FROM "workspace_plans";