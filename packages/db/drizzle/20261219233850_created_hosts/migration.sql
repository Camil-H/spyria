CREATE TABLE "created_host_periods" (
	"workspace_id" text,
	"id" text,
	"host_id" text NOT NULL,
	"size" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"stopped_at" timestamp with time zone,
	CONSTRAINT "created_host_periods_pkey" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "created_host_periods_size" CHECK ("size" in ('small', 'medium', 'large'))
);
--> statement-breakpoint
ALTER TABLE "runtime_hosts" ADD COLUMN "machine_state" text;--> statement-breakpoint
ALTER TABLE "runtime_hosts" ADD COLUMN "machine_desired_state" text;--> statement-breakpoint
ALTER TABLE "runtime_hosts" ADD COLUMN "machine_size" text;--> statement-breakpoint
ALTER TABLE "runtime_hosts" ADD COLUMN "machine_pending_size" text;--> statement-breakpoint
ALTER TABLE "runtime_hosts" ADD COLUMN "idle_stop_minutes" integer;--> statement-breakpoint
ALTER TABLE "runtime_hosts" ADD COLUMN "machine_failure" text;--> statement-breakpoint
ALTER TABLE "runtime_hosts" ADD COLUMN "machine_state_changed_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "created_host_periods_workspace_id_started_at_index" ON "created_host_periods" ("workspace_id","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "created_host_periods_one_open_per_host" ON "created_host_periods" ("workspace_id","host_id") WHERE "stopped_at" is null;--> statement-breakpoint
ALTER TABLE "created_host_periods" ADD CONSTRAINT "created_host_periods_SsEW810q2nU0_fkey" FOREIGN KEY ("workspace_id","host_id") REFERENCES "runtime_hosts"("workspace_id","id");--> statement-breakpoint
ALTER PUBLICATION "spyria_zero" DROP TABLE "runtime_hosts";--> statement-breakpoint
ALTER PUBLICATION "spyria_zero" ADD TABLE "runtime_hosts" ("workspace_id", "id", "name", "claim_expires_at", "status", "capacity", "running_runtimes", "host_version", "protocol_version", "last_seen_at", "created_by", "owner_id", "created_at", "removed_at", "delete_runtimes_on_removal", "machine_state", "machine_desired_state", "machine_size", "machine_pending_size", "idle_stop_minutes", "machine_failure", "machine_state_changed_at");
