CREATE TABLE "evaluations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"repo_id" bigint,
	"benchmark_id" bigint,
	"group_id" bigint,
	"batch_id" uuid,
	"revision" integer DEFAULT 1 NOT NULL,
	"status" text NOT NULL,
	"model" text NOT NULL,
	"model_name" text NOT NULL,
	"model_label" text NOT NULL,
	"sandbox" text NOT NULL,
	"tenant" text NOT NULL,
	"started_by" text NOT NULL,
	"dataset_key" text,
	"error" text,
	"created_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	"config" jsonb NOT NULL,
	"hydrated" boolean DEFAULT true NOT NULL,
	CONSTRAINT "evaluations_scope" CHECK (num_nonnulls("evaluations"."repo_id", "evaluations"."benchmark_id", "evaluations"."group_id") = 1)
);
--> statement-breakpoint
CREATE TABLE "trials" (
	"evaluation_id" uuid NOT NULL,
	"trial_index" integer NOT NULL,
	"task_id" text NOT NULL,
	"run_id" text NOT NULL,
	"harness" text NOT NULL,
	"status" text NOT NULL,
	"claim" uuid,
	"rewards" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text,
	"started_at" timestamp with time zone,
	"solver_started_at" timestamp with time zone,
	"agent_started_at" timestamp with time zone,
	"agent_finished_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"api_cost_usd" double precision,
	"billed_cost_usd" double precision,
	"cost_source" text,
	"token_usage" jsonb,
	"failure_summary" jsonb,
	"artifacts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"output_key" text,
	"metadata" jsonb,
	CONSTRAINT "trials_evaluation_id_trial_index_pk" PRIMARY KEY("evaluation_id","trial_index")
);
--> statement-breakpoint
CREATE TABLE "trial_attempts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"evaluation_id" uuid NOT NULL,
	"trial_index" integer NOT NULL,
	"attempt_number" integer NOT NULL,
	"status" text NOT NULL,
	"error" text,
	"claimed_at" timestamp with time zone NOT NULL,
	"solver_started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "trials" ADD CONSTRAINT "trials_evaluation_id_evaluations_id_fk" FOREIGN KEY ("evaluation_id") REFERENCES "public"."evaluations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "trial_attempts" ADD CONSTRAINT "trial_attempts_trial_fk" FOREIGN KEY ("evaluation_id","trial_index") REFERENCES "public"."trials"("evaluation_id","trial_index") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "evaluations_repo_created" ON "evaluations" USING btree ("repo_id","created_at");
--> statement-breakpoint
CREATE INDEX "evaluations_benchmark_created" ON "evaluations" USING btree ("benchmark_id","created_at");
--> statement-breakpoint
CREATE INDEX "evaluations_group_created" ON "evaluations" USING btree ("group_id","created_at");
--> statement-breakpoint
CREATE INDEX "evaluations_batch" ON "evaluations" USING btree ("batch_id");
--> statement-breakpoint
CREATE INDEX "trials_task" ON "trials" USING btree ("run_id","task_id");
--> statement-breakpoint
CREATE INDEX "trial_attempts_trial" ON "trial_attempts" USING btree ("evaluation_id","trial_index","attempt_number");
--> statement-breakpoint
-- Migrate existing summary rows from evaluation_summaries, benchmark_summaries, and group_summaries
-- into normalized evaluations and trials rows. Marked hydrated = false so a detail read hydrates
-- legacy snapshot logs/steps/artifacts from object storage once on demand.
WITH "legacy_summaries" AS (
	SELECT "id", "repo_id", NULL::bigint AS "benchmark_id", NULL::bigint AS "group_id", "revision",
		replace("body", '\u0000', '')::jsonb AS "j"
	FROM "evaluation_summaries"
	UNION ALL
	SELECT "id", NULL::bigint AS "repo_id", "benchmark_id", NULL::bigint AS "group_id", "revision",
		replace("body", '\u0000', '')::jsonb AS "j"
	FROM "benchmark_summaries"
	UNION ALL
	SELECT "id", NULL::bigint AS "repo_id", NULL::bigint AS "benchmark_id", "group_id", "revision",
		replace("body", '\u0000', '')::jsonb AS "j"
	FROM "group_summaries"
)
INSERT INTO "evaluations" (
	"id", "repo_id", "benchmark_id", "group_id", "batch_id", "revision", "status",
	"model", "model_name", "model_label", "sandbox", "tenant", "started_by",
	"dataset_key", "error", "created_at", "finished_at", "deleted_at", "deleted_by",
	"config", "hydrated"
)
SELECT
	"id",
	"repo_id",
	"benchmark_id",
	"group_id",
	CASE
		WHEN COALESCE(NULLIF("j"->>'batchId', ''), NULLIF("j"->>'comparisonId', '')) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
		THEN COALESCE(NULLIF("j"->>'batchId', ''), NULLIF("j"->>'comparisonId', ''))::uuid
		ELSE NULL
	END,
	GREATEST("revision", COALESCE(("j"->>'revision')::integer, 1)),
	"j"->>'status',
	COALESCE("j"->>'model', ''),
	COALESCE("j"->>'modelName', ''),
	COALESCE("j"->>'modelLabel', "j"->>'modelName', ''),
	COALESCE("j"->>'sandbox', ''),
	COALESCE("j"->>'tenant', ''),
	COALESCE("j"->>'startedBy', ''),
	"j"->>'datasetKey',
	"j"->>'error',
	("j"->>'createdAt')::timestamp with time zone,
	NULLIF("j"->>'finishedAt', '')::timestamp with time zone,
	NULLIF("j"->>'deletedAt', '')::timestamp with time zone,
	"j"->>'deletedBy',
	"j" - ARRAY[
		'id', 'repoId', 'benchmarkId', 'groupId', 'batchId', 'comparisonId', 'revision',
		'status', 'model', 'modelName', 'modelLabel', 'sandbox', 'tenant', 'startedBy',
		'datasetKey', 'error', 'createdAt', 'finishedAt', 'deletedAt', 'deletedBy',
		'trials', 'sourceRepository'
	],
	false
FROM "legacy_summaries"
WHERE ("j"->>'status') IN ('queued', 'running', 'completed', 'failed')
	AND NULLIF("j"->>'createdAt', '') IS NOT NULL
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
WITH "legacy_summaries" AS (
	SELECT "id", replace("body", '\u0000', '')::jsonb AS "j" FROM "evaluation_summaries"
	UNION ALL
	SELECT "id", replace("body", '\u0000', '')::jsonb AS "j" FROM "benchmark_summaries"
	UNION ALL
	SELECT "id", replace("body", '\u0000', '')::jsonb AS "j" FROM "group_summaries"
)
INSERT INTO "trials" (
	"evaluation_id", "trial_index", "task_id", "run_id", "harness", "status", "claim",
	"rewards", "error", "started_at", "solver_started_at", "agent_started_at",
	"agent_finished_at", "finished_at", "api_cost_usd", "billed_cost_usd", "cost_source",
	"token_usage", "failure_summary", "artifacts", "output_key", "metadata"
)
SELECT
	"s"."id",
	("t"."ord" - 1)::integer,
	COALESCE("t"."trial"->>'taskId', ''),
	COALESCE("t"."trial"->>'runId', ''),
	COALESCE("t"."trial"->>'harness', ''),
	CASE
		WHEN ("t"."trial"->>'status') IN ('queued', 'running', 'completed', 'failed')
		THEN "t"."trial"->>'status'
		ELSE 'failed'
	END,
	CASE
		WHEN ("t"."trial"->>'claim') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
		THEN ("t"."trial"->>'claim')::uuid
		ELSE NULL
	END,
	CASE WHEN jsonb_typeof("t"."trial"->'rewards') = 'object' THEN "t"."trial"->'rewards' ELSE '{}'::jsonb END,
	"t"."trial"->>'error',
	NULLIF("t"."trial"->>'startedAt', '')::timestamp with time zone,
	NULLIF("t"."trial"->>'solverStartedAt', '')::timestamp with time zone,
	NULLIF("t"."trial"->>'agentStartedAt', '')::timestamp with time zone,
	NULLIF("t"."trial"->>'agentFinishedAt', '')::timestamp with time zone,
	NULLIF("t"."trial"->>'finishedAt', '')::timestamp with time zone,
	NULLIF("t"."trial"->>'apiCostUsd', '')::double precision,
	NULLIF("t"."trial"->>'billedCostUsd', '')::double precision,
	"t"."trial"->>'costSource',
	"t"."trial"->'tokenUsage',
	"t"."trial"->'failureSummary',
	CASE WHEN jsonb_typeof("t"."trial"->'artifacts') = 'array' THEN "t"."trial"->'artifacts' ELSE '[]'::jsonb END,
	NULL,
	NULLIF(
		"t"."trial" - ARRAY[
			'taskId', 'runId', 'harness', 'status', 'claim', 'rewards', 'error', 'log',
			'steps', 'artifacts', 'startedAt', 'solverStartedAt', 'agentStartedAt',
			'agentFinishedAt', 'finishedAt', 'apiCostUsd', 'billedCostUsd', 'costSource',
			'tokenUsage', 'failureSummary'
		],
		'{}'::jsonb
	)
FROM "legacy_summaries" "s"
JOIN "evaluations" "e" ON "e"."id" = "s"."id"
CROSS JOIN LATERAL jsonb_array_elements(
	CASE WHEN jsonb_typeof("s"."j"->'trials') = 'array' THEN "s"."j"->'trials' ELSE '[]'::jsonb END
) WITH ORDINALITY AS "t"("trial", "ord")
ON CONFLICT ("evaluation_id", "trial_index") DO NOTHING;
--> statement-breakpoint
DROP TABLE "evaluation_summaries";
--> statement-breakpoint
DROP TABLE "benchmark_summaries";
--> statement-breakpoint
DROP TABLE "group_summaries";
