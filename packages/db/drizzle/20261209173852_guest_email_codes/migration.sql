CREATE TABLE "guest_email_codes" (
	"workspace_id" text,
	"email" text,
	"code_hash" text NOT NULL,
	"failed_attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "guest_email_codes_pkey" PRIMARY KEY("workspace_id","email"),
	CONSTRAINT "guest_email_codes_email_normalized" CHECK ("email" = lower(btrim("email")))
);
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "signed_in_with_email_code" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "guest_email_codes_email_index" ON "guest_email_codes" ("email");--> statement-breakpoint
ALTER TABLE "guest_email_codes" ADD CONSTRAINT "guest_email_codes_workspace_id_workspaces_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("workspace_id");