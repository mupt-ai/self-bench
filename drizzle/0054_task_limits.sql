ALTER TABLE "tasks" ADD COLUMN "limits" jsonb;--> statement-breakpoint
-- Each repository's agent time and test sites move onto its tasks, so every task keeps what it had.
UPDATE "tasks" SET "limits" = jsonb_build_object('agentMinutes', "repos"."agent_minutes")
FROM "repos" WHERE "repos"."id" = "tasks"."repo_id" AND "repos"."agent_minutes" <> 40;--> statement-breakpoint
UPDATE "tasks" SET "limits" = coalesce("tasks"."limits", '{}'::jsonb) || jsonb_build_object('addedTestHosts', to_jsonb("repos"."grading_hosts"))
FROM "repos" WHERE "repos"."id" = "tasks"."repo_id" AND cardinality("repos"."grading_hosts") > 0;
