UPDATE "workspace_roles" SET "name" = "name" || ' (custom)'
WHERE lower("name") = 'external guest' AND NOT "built_in";--> statement-breakpoint
INSERT INTO "workspace_roles" ("workspace_id", "id", "name", "built_in")
SELECT "workspace_id", 'external-guest', 'External guest', true FROM "workspaces"
ON CONFLICT DO NOTHING;
