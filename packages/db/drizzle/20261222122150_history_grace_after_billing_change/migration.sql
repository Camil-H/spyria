CREATE FUNCTION "current_billing"() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN current_setting('spyria.billing', true) = 'stripe' THEN 'stripe' ELSE 'off' END
$$;
--> statement-breakpoint
CREATE FUNCTION "history_period_days_on"(billing text, plan text, history_days integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE CASE WHEN billing = 'stripe' THEN plan END WHEN 'starter' THEN 90 WHEN 'team' THEN NULL ELSE history_days END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "history_plan_of"(plan text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN current_billing() = 'stripe' THEN plan END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "history_period_days_of"(plan text, history_days integer) RETURNS integer LANGUAGE sql STABLE AS $$
  SELECT history_period_days_on(current_billing(), plan, history_days)
$$;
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
