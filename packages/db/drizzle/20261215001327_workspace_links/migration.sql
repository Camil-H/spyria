CREATE TABLE "workspace_links" (
	"id" text PRIMARY KEY,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "workspace_links_used_or_revoked" CHECK ((used_at is null) <> (revoked_at is null))
);
