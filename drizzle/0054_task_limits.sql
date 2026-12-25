ALTER TABLE "tasks" ADD COLUMN "limits" jsonb;--> statement-breakpoint
-- Each repository's agent time and test sites move onto its tasks, so every task keeps what it had.
UPDATE "tasks" SET "limits" = jsonb_build_object('agentMinutes', "repos"."agent_minutes")
FROM "repos" WHERE "repos"."id" = "tasks"."repo_id" AND "repos"."agent_minutes" <> 40;--> statement-breakpoint
-- vercel/next.js lists sites that only these three tasks' tests load.
UPDATE "tasks" SET "limits" = coalesce("tasks"."limits", '{}'::jsonb) || jsonb_build_object('addedTestHosts', to_jsonb("repos"."grading_hosts"))
FROM "repos" WHERE "repos"."id" = "tasks"."repo_id" AND cardinality("repos"."grading_hosts") > 0
  AND (lower("repos"."full_name") <> 'vercel/next.js' OR "tasks"."task_id" IN ('nextjs-pr-98446', 'nextjs-pr-98993', 'nextjs-pr-99049'));
