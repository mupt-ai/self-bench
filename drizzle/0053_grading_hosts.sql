ALTER TABLE "repos" ADD COLUMN "grading_hosts" text[] DEFAULT ARRAY[]::text[] NOT NULL;
