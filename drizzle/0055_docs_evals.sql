ALTER TABLE "repos" ADD COLUMN "docs_eval" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Mark legacy datasets that can be identified by a connected Documentation Review source.
-- Do not assume every docs-* eval is internal: users can author benchmarks with those names.
UPDATE "repos" AS dataset SET "docs_eval" = true
FROM "repos" AS source
WHERE dataset."kind" = 'eval' AND source."kind" = 'github' AND source."docs_check"
  AND source."org_id" = dataset."org_id"
  AND dataset."full_name" = 'evals/docs-' || left(encode(sha256(convert_to(source."org_id"::text || ':' || source."github_id"::text, 'UTF8')), 'hex'), 20);
