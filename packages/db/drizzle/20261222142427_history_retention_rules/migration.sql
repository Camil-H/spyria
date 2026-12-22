INSERT INTO "workspace_role_permissions" ("workspace_id", "role_id", "permission")
SELECT "workspace_id", 'admin', 'history.manage' FROM "workspace_roles" WHERE "id" = 'admin'
ON CONFLICT DO NOTHING;
--> statement-breakpoint
ALTER PUBLICATION "spyria_zero" ADD TABLE "workspace_plans" ("workspace_id", "plan");
--> statement-breakpoint
ALTER PUBLICATION "spyria_zero" DROP TABLE "chats";
--> statement-breakpoint
ALTER PUBLICATION "spyria_zero" ADD TABLE "chats" ("workspace_id", "id", "type", "visibility", "mode", "owner_kind", "owner_user_id", "owner_service_identity_id", "name", "model", "reasoning_effort", "subagent_policy", "harness", "local_session", "git_branch", "repository", "base_branch", "origin_chat_id", "agent_turn_message_id", "agent_turn_reply_to_id", "context_tokens", "context_window", "tool_servers_off", "archived", "created_at", "last_expired_seq", "has_hidden_history");
--> statement-breakpoint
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
CREATE FUNCTION "current_billing"() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN current_setting('spyria.billing', true) = 'stripe' THEN 'stripe' ELSE 'off' END
$$;
--> statement-breakpoint
CREATE FUNCTION "history_period_days_on"(billing text, plan text, history_days integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE CASE WHEN billing = 'stripe' THEN plan END WHEN 'starter' THEN 90 WHEN 'team' THEN NULL ELSE history_days END
$$;
--> statement-breakpoint
CREATE FUNCTION "history_plan_of"(plan text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN current_billing() = 'stripe' THEN plan END
$$;
--> statement-breakpoint
CREATE FUNCTION "history_period_days_of"(plan text, history_days integer) RETURNS integer LANGUAGE sql STABLE AS $$
  SELECT history_period_days_on(current_billing(), plan, history_days)
$$;
--> statement-breakpoint
CREATE FUNCTION "history_period_days"(workspace text) RETURNS integer LANGUAGE sql STABLE AS $$
  SELECT history_period_days_of(plans.plan, workspaces.history_days)
  FROM workspaces LEFT JOIN workspace_plans plans ON plans.workspace_id = workspaces.workspace_id
  WHERE workspaces.workspace_id = workspace
$$;
--> statement-breakpoint
CREATE FUNCTION "history_kept_since"(workspace text) RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT date_bin('1 day', now() - make_interval(days => days), 'epoch'::timestamptz)
  FROM (SELECT history_period_days(workspace) AS days) period WHERE days IS NOT NULL
$$;
--> statement-breakpoint
CREATE FUNCTION "is_history_period_shorter"(old_days integer, new_days integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT new_days IS NOT NULL AND (old_days IS NULL OR new_days < old_days)
$$;
--> statement-breakpoint
CREATE FUNCTION "history_grace_days_after"(
  ended_days integer, grace_days integer, grace_ends_at timestamptz
) RETURNS integer LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN grace_ends_at IS NULL OR grace_ends_at <= now() THEN ended_days
    WHEN ended_days IS NULL OR grace_days IS NULL THEN NULL
    ELSE greatest(ended_days, grace_days)
  END
$$;
--> statement-breakpoint
CREATE FUNCTION "history_deleted_before"(workspace text) RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN history_period_days(workspace) IS NULL THEN NULL
    WHEN history_grace_ends_at > now() AND history_grace_days IS NULL THEN NULL
    ELSE now() - make_interval(days => greatest(
      history_period_days(workspace), CASE WHEN history_grace_ends_at > now() THEN history_grace_days END
    ) + 7)
  END
  FROM workspaces WHERE workspace_id = workspace AND suspended_at IS NULL AND deleted_at IS NULL
$$;
--> statement-breakpoint
CREATE FUNCTION "request_history_run"(workspace text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO jobs (workspace_id, id, type, payload, run_at, attempts, state)
  VALUES (workspace, gen_random_uuid()::text, 'history.retention', '{}'::jsonb, now(), 0, 'queued')
  ON CONFLICT ("workspace_id", "type")
    WHERE ("type" like '%.sweep' or "type" in ('usage.sync', 'history.retention')) and "state" = 'queued'
  DO UPDATE SET run_at = least(jobs.run_at, excluded.run_at)
$$;
--> statement-breakpoint
CREATE FUNCTION "keep_history_after_chosen_period_change"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  plan_name text := (SELECT plan FROM workspace_plans WHERE workspace_id = NEW.workspace_id);
  ended_days integer := history_period_days_of(plan_name, OLD.history_days);
BEGIN
  IF NEW.history_days IS NOT DISTINCT FROM OLD.history_days THEN
    RETURN NEW;
  END IF;
  IF is_history_period_shorter(ended_days, history_period_days_of(plan_name, NEW.history_days)) THEN
    NEW.history_grace_days := history_grace_days_after(ended_days, OLD.history_grace_days, OLD.history_grace_ends_at);
    NEW.history_grace_ends_at := now() + interval '7 days';
  END IF;
  PERFORM request_history_run(NEW.workspace_id);
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "workspaces_history_grace" BEFORE UPDATE OF "history_days" ON "workspaces"
FOR EACH ROW EXECUTE FUNCTION "keep_history_after_chosen_period_change"();
--> statement-breakpoint
CREATE FUNCTION "keep_history_after_plan_change"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  chosen_days integer := (SELECT history_days FROM workspaces WHERE workspace_id = NEW.workspace_id);
  ended_days integer := history_period_days_of(CASE WHEN TG_OP = 'UPDATE' THEN OLD.plan END, chosen_days);
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.plan IS NOT DISTINCT FROM OLD.plan THEN
    RETURN NULL;
  END IF;
  IF is_history_period_shorter(ended_days, history_period_days_of(NEW.plan, chosen_days)) THEN
    UPDATE workspaces SET
      history_grace_days = history_grace_days_after(ended_days, history_grace_days, history_grace_ends_at),
      history_grace_ends_at = now() + interval '7 days'
    WHERE workspace_id = NEW.workspace_id;
  END IF;
  PERFORM request_history_run(NEW.workspace_id);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "workspace_plans_history_grace" AFTER INSERT OR UPDATE OF "plan" ON "workspace_plans"
FOR EACH ROW EXECUTE FUNCTION "keep_history_after_plan_change"();
--> statement-breakpoint
UPDATE "workspaces" SET "history_billing" = current_billing();
--> statement-breakpoint
CREATE FUNCTION "keep_history_after_billing_change"(workspace text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  seen record;
  ended_days integer;
  is_shorter boolean;
BEGIN
  SELECT workspaces.history_billing, workspaces.history_days, workspaces.history_grace_days,
    workspaces.history_grace_ends_at, plans.plan
  INTO seen
  FROM workspaces LEFT JOIN workspace_plans plans ON plans.workspace_id = workspaces.workspace_id
  WHERE workspaces.workspace_id = workspace
  FOR UPDATE OF workspaces;
  IF NOT FOUND OR seen.history_billing IS NOT DISTINCT FROM current_billing() THEN
    RETURN;
  END IF;
  ended_days := history_period_days_on(seen.history_billing, seen.plan, seen.history_days);
  is_shorter := seen.history_billing IS NOT NULL
    AND is_history_period_shorter(ended_days, history_period_days_on(current_billing(), seen.plan, seen.history_days));
  UPDATE workspaces SET
    history_billing = current_billing(),
    history_grace_days = CASE WHEN is_shorter
      THEN history_grace_days_after(ended_days, seen.history_grace_days, seen.history_grace_ends_at)
      ELSE history_grace_days END,
    history_grace_ends_at = CASE WHEN is_shorter THEN now() + interval '7 days' ELSE history_grace_ends_at END
  WHERE workspace_id = workspace;
END
$$;
--> statement-breakpoint
CREATE FUNCTION "is_history_hidden"(dated_at timestamptz, kept_since timestamptz) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(dated_at < kept_since, false)
$$;
--> statement-breakpoint
CREATE FUNCTION "is_original_history_hidden"(original_created_at timestamptz, kept_since timestamptz) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(original_created_at < coalesce(kept_since, 'epoch'::timestamptz + interval '1 millisecond'), false)
$$;
--> statement-breakpoint
CREATE FUNCTION "set_message_hidden"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  kept_since timestamptz := history_kept_since(NEW.workspace_id);
BEGIN
  NEW.hidden := is_history_hidden(NEW.history_dated_at, kept_since);
  NEW.original_hidden := is_original_history_hidden(NEW.original_created_at, kept_since);
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "messages_set_hidden" BEFORE INSERT OR UPDATE OF "step", "created_at", "history_dated_at", "kind", "reply_to_id", "thread_root_id", "original_created_at" ON "messages"
FOR EACH ROW EXECUTE FUNCTION "set_message_hidden"();
--> statement-breakpoint
CREATE FUNCTION "refresh_chats_hidden_history"(workspace text, chat_ids text[]) RETURNS void LANGUAGE sql AS $$
  UPDATE chats SET has_hidden_history = flagged.has_hidden
  FROM (
    SELECT chats.id, EXISTS(
      SELECT 1 FROM messages WHERE messages.workspace_id = workspace AND messages.chat_id = chats.id AND messages.hidden
    ) AS has_hidden
    FROM chats WHERE chats.workspace_id = workspace AND chats.id = ANY(chat_ids)
  ) flagged
  WHERE chats.workspace_id = workspace AND chats.id = flagged.id AND chats.has_hidden_history <> flagged.has_hidden
$$;
--> statement-breakpoint
CREATE FUNCTION "flag_chat_hidden_history"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.hidden THEN
    UPDATE chats SET has_hidden_history = true
    WHERE workspace_id = NEW.workspace_id AND id = NEW.chat_id AND NOT has_hidden_history;
  ELSE
    PERFORM refresh_chats_hidden_history(NEW.workspace_id, ARRAY[NEW.chat_id]);
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "messages_flag_chat_hidden_history" AFTER INSERT ON "messages"
FOR EACH ROW WHEN (NEW.hidden) EXECUTE FUNCTION "flag_chat_hidden_history"();
--> statement-breakpoint
CREATE TRIGGER "messages_flag_chat_shown_history" AFTER UPDATE ON "messages"
FOR EACH ROW WHEN (OLD.hidden IS DISTINCT FROM NEW.hidden) EXECUTE FUNCTION "flag_chat_hidden_history"();
--> statement-breakpoint
CREATE FUNCTION "mark_history_hidden"(workspace text, batch integer) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  kept_since timestamptz := history_kept_since(workspace);
  original_kept_since timestamptz := coalesce(kept_since, 'epoch'::timestamptz + interval '1 millisecond');
  changing_ids text[];
  marked integer;
BEGIN
  SELECT array_agg(id ORDER BY id) INTO changing_ids FROM (
    SELECT id FROM (
      (SELECT id FROM messages WHERE workspace_id = workspace AND NOT hidden AND history_dated_at < kept_since LIMIT batch)
      UNION
      (SELECT id FROM messages WHERE workspace_id = workspace AND hidden
        AND (kept_since IS NULL OR history_dated_at >= kept_since) LIMIT batch)
      UNION
      (SELECT id FROM messages WHERE workspace_id = workspace AND NOT original_hidden
        AND original_created_at < original_kept_since LIMIT batch)
      UNION
      (SELECT id FROM messages WHERE workspace_id = workspace AND original_hidden
        AND original_created_at >= original_kept_since LIMIT batch)
    ) candidates ORDER BY id LIMIT batch
  ) changing;
  IF changing_ids IS NULL THEN
    RETURN 0;
  END IF;
  PERFORM 1 FROM chats
  WHERE workspace_id = workspace
    AND id IN (SELECT chat_id FROM messages WHERE workspace_id = workspace AND id = ANY(changing_ids))
  ORDER BY id FOR UPDATE;
  WITH marked_rows AS (
    UPDATE messages SET
      hidden = is_history_hidden(history_dated_at, kept_since),
      original_hidden = is_original_history_hidden(original_created_at, kept_since)
    WHERE workspace_id = workspace AND id = ANY(changing_ids)
    RETURNING 1
  )
  SELECT count(*)::int INTO marked FROM marked_rows;
  RETURN marked;
END
$$;
--> statement-breakpoint
UPDATE "messages" SET
  "hidden" = is_history_hidden(history_dated_at, history_kept_since(workspace_id)),
  "original_hidden" = is_original_history_hidden(original_created_at, history_kept_since(workspace_id));
--> statement-breakpoint
UPDATE "chats" SET "has_hidden_history" = EXISTS(
  SELECT 1 FROM messages WHERE messages.workspace_id = chats.workspace_id AND messages.chat_id = chats.id AND messages.hidden
);
--> statement-breakpoint
CREATE FUNCTION "is_session_state_event"(type text, payload jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT type = 'agent.event' AND (
    coalesce(payload->'event'->'update'->>'sessionUpdate', '') IN ('session_started', 'config_option_update')
    OR coalesce(payload->'event'->>'key', '') = 'agent_state'
  )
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
  IF TG_OP = 'DELETE' AND OLD.workspace_id = current_setting('spyria.expiring_history', true)
    AND NOT is_session_state_event(OLD.type, OLD.payload) AND (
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
