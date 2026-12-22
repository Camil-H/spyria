ALTER TABLE "workspaces" ADD COLUMN "history_grace_days" integer;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "history_grace_ends_at" timestamp with time zone;