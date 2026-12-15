ALTER TABLE "repos" ADD COLUMN "pr_benchmark" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "repos" ADD COLUMN "docs_check" boolean DEFAULT false NOT NULL;
