ALTER TABLE "workspaces" ADD COLUMN "history_billing" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_history_billing" CHECK ("history_billing" in ('off', 'stripe'));