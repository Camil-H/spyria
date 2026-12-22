DROP INDEX "messages_created_at_index";
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "history_dated_at" timestamp with time zone;
--> statement-breakpoint
CREATE FUNCTION "message_history_dated_at"(workspace text, message text, step jsonb, created_at timestamptz) RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN step->>'type' IN ('pull_request', 'dev_loop') THEN greatest(created_at, (
    SELECT max(events.created_at) FROM events
    WHERE events.workspace_id = workspace AND events.type = 'message.step_changed' AND events.payload->>'messageId' = message
  )) ELSE created_at END
$$;
--> statement-breakpoint
UPDATE "messages" SET "history_dated_at" = message_history_dated_at(workspace_id, id, step, created_at);
--> statement-breakpoint
ALTER TABLE "messages" ALTER COLUMN "history_dated_at" SET DEFAULT now();
--> statement-breakpoint
ALTER TABLE "messages" ALTER COLUMN "history_dated_at" SET NOT NULL;
--> statement-breakpoint
CREATE INDEX "messages_history_dated_at_index" ON "messages" ("workspace_id","history_dated_at");
--> statement-breakpoint
CREATE FUNCTION "set_message_history_dated_at"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.history_dated_at := message_history_dated_at(NEW.workspace_id, NEW.id, NEW.step, NEW.created_at);
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "messages_history_dated_at" BEFORE INSERT OR UPDATE OF "step", "created_at", "history_dated_at" ON "messages"
FOR EACH ROW EXECUTE FUNCTION "set_message_history_dated_at"();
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
      WHEN OLD.type IN ('message.posted', 'message.replied', 'agent.event') THEN coalesce(
        (SELECT history_dated_at FROM messages WHERE workspace_id = OLD.workspace_id AND id = OLD.id), OLD.created_at
      )
      WHEN OLD.type IN ('message.edited', 'message.deleted', 'message.step_changed', 'message.picked_up', 'message.requeued')
        THEN (SELECT history_dated_at FROM messages WHERE workspace_id = OLD.workspace_id AND id = OLD.payload->>'messageId')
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
