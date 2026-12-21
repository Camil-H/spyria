ALTER TABLE "messages" DROP CONSTRAINT "messages_workspace_id_reply_to_id_messages_workspace_id_id_fkey";--> statement-breakpoint
ALTER TABLE "messages" DROP CONSTRAINT "messages_3vmeRlAcBGif_fkey";--> statement-breakpoint
ALTER TABLE "messages" DROP CONSTRAINT "messages_Ol4c5GLLZdnM_fkey";--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "history_days" integer;--> statement-breakpoint
DROP INDEX "jobs_one_queued_sweep";--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_one_queued_sweep" ON "jobs" ("workspace_id","type") WHERE ("type" like '%.sweep' or "type" in ('usage.sync', 'history.retention')) and "state" = 'queued';--> statement-breakpoint
CREATE INDEX "events_message_index" ON "events" ("workspace_id",("payload" ->> 'messageId')) WHERE ("payload" ->> 'messageId') is not null;--> statement-breakpoint
CREATE INDEX "events_agent_created_at_index" ON "events" ("workspace_id","created_at") WHERE "type" = 'agent.event';--> statement-breakpoint
CREATE INDEX "messages_created_at_index" ON "messages" ("workspace_id","created_at");--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_history_days" CHECK ("history_days" in (30, 90, 365, 730, 1825, 2555));--> statement-breakpoint
CREATE FUNCTION "history_period_days"(workspace text) RETURNS integer LANGUAGE sql STABLE AS $$
  SELECT CASE plans.plan WHEN 'starter' THEN 90 WHEN 'team' THEN NULL ELSE workspaces.history_days END
  FROM workspaces LEFT JOIN workspace_plans plans ON plans.workspace_id = workspaces.workspace_id
  WHERE workspaces.workspace_id = workspace
$$;
--> statement-breakpoint
CREATE FUNCTION "history_deleted_before"(workspace text) RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT now() - make_interval(days => history_period_days(workspace) + 7)
  FROM workspaces WHERE workspace_id = workspace AND suspended_at IS NULL AND deleted_at IS NULL
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "reject_event_change"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  redacted_message_id text := CASE WHEN OLD.type = 'message.edited' THEN OLD.payload->>'messageId' ELSE OLD.id END;
BEGIN
  IF TG_OP = 'DELETE' AND OLD.workspace_id = current_setting('spyria.purging_workspace', true) AND EXISTS(
    SELECT 1 FROM workspaces WHERE workspace_id = OLD.workspace_id AND deleted_at IS NOT NULL AND purge_at <= now()
  ) THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'DELETE' AND OLD.workspace_id = current_setting('spyria.expiring_history', true) AND (
    CASE
      WHEN OLD.type IN ('message.posted', 'message.replied', 'agent.event') THEN OLD.created_at
      WHEN OLD.type IN ('message.edited', 'message.deleted', 'message.step_changed', 'message.picked_up', 'message.requeued')
        THEN (SELECT created_at FROM messages WHERE workspace_id = OLD.workspace_id AND id = OLD.payload->>'messageId')
    END
  ) < history_deleted_before(OLD.workspace_id) THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE'
    AND OLD.type IN ('message.posted', 'message.replied', 'message.edited')
    AND OLD.workspace_id || '/' || redacted_message_id = current_setting('spyria.redacting_message', true)
    AND NEW.workspace_id = OLD.workspace_id AND NEW.chat_id = OLD.chat_id AND NEW.id = OLD.id
    AND NEW.seq = OLD.seq AND NEW.type = OLD.type AND NEW.actor IS NOT DISTINCT FROM OLD.actor
    AND NEW.actor_kind IS NOT DISTINCT FROM OLD.actor_kind AND NEW.on_behalf_of IS NOT DISTINCT FROM OLD.on_behalf_of
    AND NEW.created_at = OLD.created_at
    AND NEW.payload = (OLD.payload - 'attachments') || '{"body": "", "redacted": true}'::jsonb
    AND EXISTS(
      SELECT 1 FROM messages WHERE workspace_id = OLD.workspace_id AND id = redacted_message_id
        AND deleted_at IS NOT NULL
    ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'events are append-only: % rejected', TG_OP;
END
$$;
--> statement-breakpoint
INSERT INTO "workspace_role_permissions" ("workspace_id", "role_id", "permission")
SELECT "workspace_id", 'admin', 'history.manage' FROM "workspace_roles" WHERE "id" = 'admin'
ON CONFLICT DO NOTHING;
