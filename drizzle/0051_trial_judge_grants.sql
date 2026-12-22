ALTER TABLE "trials" ADD COLUMN "judge_grant" uuid;--> statement-breakpoint
ALTER TABLE "trials" ADD COLUMN "judge_grant_until" timestamp with time zone;
