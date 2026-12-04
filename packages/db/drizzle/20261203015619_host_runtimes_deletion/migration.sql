ALTER TABLE "runtime_hosts" ADD COLUMN "delete_runtimes_on_removal" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER PUBLICATION "spyria_zero" DROP TABLE "runtime_hosts";--> statement-breakpoint
ALTER PUBLICATION "spyria_zero" ADD TABLE "runtime_hosts" ("workspace_id", "id", "name", "claim_expires_at", "status", "capacity", "running_runtimes", "host_version", "protocol_version", "last_seen_at", "created_by", "owner_id", "created_at", "removed_at", "delete_runtimes_on_removal");
