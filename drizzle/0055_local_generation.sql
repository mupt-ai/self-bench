CREATE TABLE "local_generation_runs" (
  "run_id" text PRIMARY KEY,
  "org_id" bigint NOT NULL REFERENCES "orgs" ("id") ON DELETE CASCADE,
  "repo_id" bigint NOT NULL REFERENCES "repos" ("id") ON DELETE CASCADE,
  "owner" bigint NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
  "revoked_at" timestamptz
);
--> statement-breakpoint
CREATE TABLE "local_generation_attempts" (
  "id" uuid PRIMARY KEY,
  "run_id" text NOT NULL REFERENCES "local_generation_runs" ("run_id") ON DELETE CASCADE,
  "job" jsonb,
  "worker_until" timestamptz NOT NULL,
  "deadline" timestamptz NOT NULL,
  "key_id" bigint,
  "lease" uuid,
  "lease_until" timestamptz,
  "result" jsonb
);
--> statement-breakpoint
CREATE INDEX "local_generation_attempts_run" ON "local_generation_attempts" ("run_id");
--> statement-breakpoint
CREATE FUNCTION revoke_local_generation_on_membership_removal() RETURNS trigger AS $$
BEGIN
  UPDATE "local_generation_runs"
  SET "revoked_at" = now()
  WHERE "org_id" = OLD."org_id" AND "owner" = OLD."user_id" AND "revoked_at" IS NULL;
  DELETE FROM "local_generation_attempts" AS attempt
  USING "local_generation_runs" AS run
  WHERE attempt."run_id" = run."run_id" AND run."org_id" = OLD."org_id" AND run."owner" = OLD."user_id";
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER revoke_local_generation AFTER DELETE ON "org_members"
FOR EACH ROW EXECUTE FUNCTION revoke_local_generation_on_membership_removal();
