CREATE TABLE "review_run_jobs" (
  "id" uuid PRIMARY KEY NOT NULL,
  "org_id" bigint NOT NULL REFERENCES "orgs"("id") ON DELETE CASCADE,
  "repo_id" bigint NOT NULL REFERENCES "repos"("id") ON DELETE CASCADE,
  "user_id" bigint NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "user_github_id" bigint NOT NULL,
  "github_repo_id" bigint NOT NULL,
  "repository" text NOT NULL,
  "selection" jsonb NOT NULL,
  "revision" text NOT NULL,
  "fingerprint" text NOT NULL,
  "status" text NOT NULL,
  "created_at" timestamptz NOT NULL,
  "updated_at" timestamptz NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "known_cost_usd" double precision DEFAULT 0 NOT NULL,
  "cost_unknown" boolean DEFAULT false NOT NULL,
  "error" text,
  "result" jsonb
);
--> statement-breakpoint
CREATE UNIQUE INDEX "review_run_jobs_active" ON "review_run_jobs" ("org_id", "repo_id", "user_id") WHERE "status" IN ('queued', 'running');
--> statement-breakpoint
CREATE INDEX "review_run_jobs_recent" ON "review_run_jobs" ("org_id", "repo_id", "user_id", "created_at");
--> statement-breakpoint
CREATE INDEX "review_run_jobs_results" ON "review_run_jobs" ("org_id", "repo_id", "created_at") WHERE "status" = 'completed';
