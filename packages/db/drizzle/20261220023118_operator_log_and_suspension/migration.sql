CREATE TABLE "operator_log" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid(),
	"action" text NOT NULL,
	"target_workspace_id" text NOT NULL,
	"target_workspace_name" text NOT NULL,
	"archive" jsonb,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "operator_log_action" CHECK (action in ('closed', 'exported', 'removed', 'erased', 'suspended', 'resumed'))
);
--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "suspended_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "operator_log_recorded_at_index" ON "operator_log" ("recorded_at");--> statement-breakpoint
CREATE FUNCTION "reject_operator_log_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'the operator log is append-only: % rejected', TG_OP;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "operator_log_append_only" BEFORE UPDATE OR DELETE ON "operator_log" FOR EACH ROW EXECUTE FUNCTION "reject_operator_log_change"();
