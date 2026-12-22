ALTER TABLE "messages" DROP CONSTRAINT "messages_workspace_id_reply_to_id_messages_workspace_id_id_fkey";--> statement-breakpoint
ALTER TABLE "messages" DROP CONSTRAINT "messages_3vmeRlAcBGif_fkey";--> statement-breakpoint
ALTER TABLE "messages" DROP CONSTRAINT "messages_Ol4c5GLLZdnM_fkey";--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "last_expired_seq" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "has_hidden_history" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "original_created_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "history_dated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "hidden" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "original_hidden" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "history_days" integer;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "history_grace_days" integer;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "history_grace_ends_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "history_billing" text;--> statement-breakpoint
DROP INDEX "jobs_one_queued_sweep";--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_one_queued_sweep" ON "jobs" ("workspace_id","type") WHERE ("type" like '%.sweep' or "type" in ('usage.sync', 'history.retention')) and "state" = 'queued';--> statement-breakpoint
CREATE INDEX "events_message_index" ON "events" ("workspace_id",("payload" ->> 'messageId')) WHERE ("payload" ->> 'messageId') is not null;--> statement-breakpoint
CREATE INDEX "events_agent_created_at_index" ON "events" ("workspace_id","created_at") WHERE "type" = 'agent.event';--> statement-breakpoint
CREATE INDEX "messages_history_dated_at_index" ON "messages" ("workspace_id","history_dated_at");--> statement-breakpoint
CREATE INDEX "messages_shown_index" ON "messages" ("workspace_id","history_dated_at") WHERE not "hidden";--> statement-breakpoint
CREATE INDEX "messages_hidden_index" ON "messages" ("workspace_id","chat_id","history_dated_at") WHERE "hidden";--> statement-breakpoint
CREATE INDEX "messages_original_shown_index" ON "messages" ("workspace_id","original_created_at") WHERE not "original_hidden" and "original_created_at" is not null;--> statement-breakpoint
CREATE INDEX "messages_original_hidden_index" ON "messages" ("workspace_id","original_created_at") WHERE "original_hidden";--> statement-breakpoint
CREATE INDEX "messages_id_index" ON "messages" ("id");--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_history_days" CHECK ("history_days" in (30, 90, 365, 730, 1825, 2555));--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_history_billing" CHECK ("history_billing" in ('off', 'stripe'));