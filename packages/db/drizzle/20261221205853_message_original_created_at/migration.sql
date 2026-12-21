ALTER TABLE "messages" ADD COLUMN "original_created_at" timestamp with time zone;
--> statement-breakpoint
CREATE FUNCTION "message_original_id"(kind text, reply_to_id text, thread_root_id text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(thread_root_id, CASE WHEN kind <> 'member' THEN reply_to_id END)
$$;
--> statement-breakpoint
CREATE FUNCTION "original_created_at_of"(workspace text, original_id text) RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN original_id IS NOT NULL THEN coalesce(
    (SELECT created_at FROM messages WHERE workspace_id = workspace AND id = original_id), 'epoch'::timestamptz
  ) END
$$;
--> statement-breakpoint
UPDATE "messages" SET "original_created_at" = original_created_at_of(workspace_id, message_original_id(kind, reply_to_id, thread_root_id))
WHERE message_original_id(kind, reply_to_id, thread_root_id) IS NOT NULL;
--> statement-breakpoint
CREATE FUNCTION "set_message_original_created_at"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.original_created_at := original_created_at_of(
    NEW.workspace_id, message_original_id(NEW.kind, NEW.reply_to_id, NEW.thread_root_id)
  );
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "messages_original_created_at" BEFORE INSERT OR UPDATE OF "kind", "reply_to_id", "thread_root_id" ON "messages"
FOR EACH ROW EXECUTE FUNCTION "set_message_original_created_at"();
