ALTER TABLE "chats" ADD COLUMN "start_branch" text;
--> statement-breakpoint
ALTER PUBLICATION "spyria_zero" DROP TABLE "chats";
--> statement-breakpoint
ALTER PUBLICATION "spyria_zero" ADD TABLE "chats" ("workspace_id", "id", "type", "visibility", "mode", "owner_kind", "owner_user_id", "owner_service_identity_id", "name", "model", "reasoning_effort", "subagent_policy", "harness", "local_session", "git_branch", "repository", "base_branch", "start_branch", "origin_chat_id", "agent_turn_message_id", "agent_turn_reply_to_id", "context_tokens", "context_window", "tool_servers_off", "archived", "created_at", "last_expired_seq", "has_hidden_history");
