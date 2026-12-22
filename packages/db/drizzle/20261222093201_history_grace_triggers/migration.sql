CREATE FUNCTION "history_period_days_of"(plan text, history_days integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE plan WHEN 'starter' THEN 90 WHEN 'team' THEN NULL ELSE history_days END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "history_period_days"(workspace text) RETURNS integer LANGUAGE sql STABLE AS $$
  SELECT history_period_days_of(plans.plan, workspaces.history_days)
  FROM workspaces LEFT JOIN workspace_plans plans ON plans.workspace_id = workspaces.workspace_id
  WHERE workspaces.workspace_id = workspace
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
CREATE OR REPLACE FUNCTION "history_deleted_before"(workspace text) RETURNS timestamptz LANGUAGE sql STABLE AS $$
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
CREATE FUNCTION "keep_history_after_chosen_period_change"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  plan_name text := (SELECT plan FROM workspace_plans WHERE workspace_id = NEW.workspace_id);
  ended_days integer := history_period_days_of(plan_name, OLD.history_days);
BEGIN
  IF is_history_period_shorter(ended_days, history_period_days_of(plan_name, NEW.history_days)) THEN
    NEW.history_grace_days := history_grace_days_after(ended_days, OLD.history_grace_days, OLD.history_grace_ends_at);
    NEW.history_grace_ends_at := now() + interval '7 days';
  END IF;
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
  IF is_history_period_shorter(ended_days, history_period_days_of(NEW.plan, chosen_days)) THEN
    UPDATE workspaces SET
      history_grace_days = history_grace_days_after(ended_days, history_grace_days, history_grace_ends_at),
      history_grace_ends_at = now() + interval '7 days'
    WHERE workspace_id = NEW.workspace_id;
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "workspace_plans_history_grace" AFTER INSERT OR UPDATE OF "plan" ON "workspace_plans"
FOR EACH ROW EXECUTE FUNCTION "keep_history_after_plan_change"();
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
