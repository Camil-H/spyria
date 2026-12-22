CREATE FUNCTION "history_plan_of"(plan text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN current_setting('spyria.billing', true) = 'stripe' THEN plan END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "history_period_days_of"(plan text, history_days integer) RETURNS integer LANGUAGE sql STABLE AS $$
  SELECT CASE history_plan_of(plan) WHEN 'starter' THEN 90 WHEN 'team' THEN NULL ELSE history_days END
$$;
