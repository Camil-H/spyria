CREATE INDEX "messages_id_index" ON "messages" ("id");--> statement-breakpoint
CREATE FUNCTION "refuse_message_reference_to_other_workspace"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  referenced_id text;
BEGIN
  FOREACH referenced_id IN ARRAY array_remove(ARRAY[NEW.reply_to_id, NEW.thread_root_id, NEW.quoted_message_id], NULL) LOOP
    IF NOT EXISTS (SELECT 1 FROM messages WHERE workspace_id = NEW.workspace_id AND id = referenced_id)
      AND EXISTS (SELECT 1 FROM messages WHERE id = referenced_id AND workspace_id <> NEW.workspace_id) THEN
      RAISE EXCEPTION 'message % references message % of another workspace', NEW.id, referenced_id
        USING ERRCODE = 'foreign_key_violation';
    END IF;
  END LOOP;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "messages_references_same_workspace" BEFORE INSERT OR UPDATE OF "reply_to_id", "thread_root_id", "quoted_message_id" ON "messages"
FOR EACH ROW EXECUTE FUNCTION "refuse_message_reference_to_other_workspace"();
