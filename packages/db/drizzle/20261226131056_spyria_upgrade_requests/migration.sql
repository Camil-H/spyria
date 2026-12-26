CREATE TABLE "spyria_upgrade_requests" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid(),
	"version" text NOT NULL,
	"from_version" text NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"outcome" text DEFAULT 'queued' NOT NULL,
	"refusal" text,
	"sent_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "spyria_upgrade_requests_requested_at_index" ON "spyria_upgrade_requests" ("requested_at");