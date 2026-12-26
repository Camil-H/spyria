CREATE FUNCTION "notify_access_end_changed"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('sessions_ended', '');
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "access_end_changed" AFTER UPDATE OF "access_expires_at" ON "memberships" FOR EACH ROW
  WHEN (OLD."access_expires_at" IS DISTINCT FROM NEW."access_expires_at")
  EXECUTE FUNCTION "notify_access_end_changed"();
