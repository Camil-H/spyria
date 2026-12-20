CREATE TABLE "workspace_plans" (
	"workspace_id" text PRIMARY KEY,
	"plan" text NOT NULL,
	"included_runtime_hours" jsonb,
	"changed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "workspace_plans_plan" CHECK ("plan" in ('starter', 'team', 'enterprise')),
	CONSTRAINT "workspace_plans_included_runtime_hours" CHECK ("included_runtime_hours" is null or "plan" = 'enterprise')
);
--> statement-breakpoint
ALTER TABLE "operator_log" ADD COLUMN "plan" jsonb;--> statement-breakpoint
ALTER TABLE "workspace_plans" ADD CONSTRAINT "workspace_plans_workspace_id_workspaces_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("workspace_id");--> statement-breakpoint
ALTER TABLE "operator_log" ADD CONSTRAINT "operator_log_plan_set" CHECK ((action = 'plan_set') = (plan is not null));--> statement-breakpoint
ALTER TABLE "operator_log" DROP CONSTRAINT "operator_log_action", ADD CONSTRAINT "operator_log_action" CHECK (action in ('closed', 'exported', 'removed', 'erased', 'suspended', 'resumed', 'plan_set'));