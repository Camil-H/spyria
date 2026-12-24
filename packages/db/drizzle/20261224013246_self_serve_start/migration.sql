CREATE TABLE "terms_acceptances" (
	"workspace_id" text,
	"user_id" text,
	"terms_url" text NOT NULL,
	"privacy_url" text NOT NULL,
	"accepted_at" timestamp with time zone NOT NULL,
	CONSTRAINT "terms_acceptances_pkey" PRIMARY KEY("workspace_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "operator_log" ADD COLUMN "self_serve" jsonb;--> statement-breakpoint
ALTER TABLE "terms_acceptances" ADD CONSTRAINT "terms_acceptances_workspace_id_workspaces_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("workspace_id");--> statement-breakpoint
ALTER TABLE "terms_acceptances" ADD CONSTRAINT "terms_acceptances_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "operator_log" ADD CONSTRAINT "operator_log_self_serve_created" CHECK ((action = 'self_serve_created') = (self_serve is not null));--> statement-breakpoint
ALTER TABLE "operator_log" DROP CONSTRAINT "operator_log_action", ADD CONSTRAINT "operator_log_action" CHECK (action in ('closed', 'exported', 'removed', 'erased', 'suspended', 'resumed', 'plan_set', 'self_serve_created'));