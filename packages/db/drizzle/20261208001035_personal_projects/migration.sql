ALTER TABLE "chats" DROP CONSTRAINT "chats_workspace_id_project_id_projects_workspace_id_id_fkey";--> statement-breakpoint
ALTER PUBLICATION "spyria_zero" DROP TABLE "chats";--> statement-breakpoint
ALTER TABLE "chats" DROP COLUMN "project_id";--> statement-breakpoint
ALTER PUBLICATION "spyria_zero" ADD TABLE "chats" ("workspace_id", "id", "type", "visibility", "mode", "owner_kind", "owner_user_id", "owner_service_identity_id", "name", "model", "reasoning_effort", "subagent_policy", "harness", "local_session", "git_branch", "repository", "base_branch", "origin_chat_id", "agent_turn_message_id", "agent_turn_reply_to_id", "context_tokens", "context_window", "tool_servers_off", "archived", "created_at");--> statement-breakpoint
DELETE FROM "projects";--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "owner_user_id" text NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "projects_owner_index" ON "projects" ("workspace_id","owner_user_id","id");--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_hSrKR8Lq0H7a_fkey" FOREIGN KEY ("workspace_id","owner_user_id") REFERENCES "memberships"("workspace_id","user_id");--> statement-breakpoint
ALTER TABLE "chat_participants" ADD COLUMN "project_id" text;--> statement-breakpoint
ALTER TABLE "chat_participants" ADD CONSTRAINT "chat_participants_OkW7xKMx4rkI_fkey" FOREIGN KEY ("workspace_id","user_id","project_id") REFERENCES "projects"("workspace_id","owner_user_id","id");
