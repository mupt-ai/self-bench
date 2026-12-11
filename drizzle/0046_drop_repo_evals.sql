-- Custom benchmarks (repos of kind 'eval', with no GitHub repository) are gone; none were ever
-- created in prod or dev, so every repository row is a GitHub one with a GitHub id.
ALTER TABLE "repos" DROP CONSTRAINT "repos_kind_identity";--> statement-breakpoint
DROP INDEX "repos_org_eval_name";--> statement-breakpoint
DELETE FROM "repos" WHERE "kind" = 'eval';--> statement-breakpoint
ALTER TABLE "repos" ALTER COLUMN "github_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "repos" DROP COLUMN "kind";
