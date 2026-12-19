ALTER TABLE "workspace_links" ADD COLUMN "issued_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspace_links" ADD COLUMN "note" text;--> statement-breakpoint
ALTER TABLE "workspace_links" ADD CONSTRAINT "workspace_links_note_length" CHECK (char_length(note) <= 200);--> statement-breakpoint
ALTER TABLE "workspace_links" DROP CONSTRAINT "workspace_links_used_or_revoked", ADD CONSTRAINT "workspace_links_used_or_revoked" CHECK (used_at is null or revoked_at is null);