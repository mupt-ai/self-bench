CREATE TABLE "public"."api_keys" (
	"id" bigserial NOT NULL,
	"user_id" bigint NOT NULL,
	"name" text NOT NULL,
	"prefix" text NOT NULL,
	"key_hash" text NOT NULL,
	"scope" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "api_keys_pkey" PRIMARY KEY (id),
	CONSTRAINT "api_keys_key_hash_unique" UNIQUE (key_hash)
);
--> statement-breakpoint
CREATE TABLE "public"."benchmark_summaries" (
	"benchmark_id" bigint NOT NULL,
	"id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"body" text NOT NULL,
	CONSTRAINT "benchmark_summaries_benchmark_id_id_pk" PRIMARY KEY (benchmark_id, id)
);
--> statement-breakpoint
CREATE TABLE "public"."benchmarks" (
	"id" bigserial NOT NULL,
	"org_id" bigint NOT NULL,
	"name" text NOT NULL,
	"ref" text NOT NULL,
	"tasks" integer NOT NULL,
	"task_list" jsonb NOT NULL,
	"added_by" bigint NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text DEFAULT 'ready'::text NOT NULL,
	"error" text,
	CONSTRAINT "benchmarks_pkey" PRIMARY KEY (id)
);
--> statement-breakpoint
CREATE TABLE "public"."billing_credit_grants" (
	"request_id" text NOT NULL,
	"admin_user_id" bigint NOT NULL,
	"target_org_id" bigint NOT NULL,
	"amount_cents" integer NOT NULL,
	"reason" text NOT NULL,
	"stripe_customer_id" text NOT NULL,
	"stripe_transaction_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_credit_grants_pkey" PRIMARY KEY (request_id)
);
--> statement-breakpoint
CREATE TABLE "public"."billing_outbox" (
	"id" bigserial NOT NULL,
	"usage_id" bigint,
	"org_id" bigint NOT NULL,
	"identifier" text NOT NULL,
	"event_name" text NOT NULL,
	"customer_id" text NOT NULL,
	"value" bigint NOT NULL,
	"status" text DEFAULT 'pending'::text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"refund_id" bigint,
	CONSTRAINT "billing_outbox_pkey" PRIMARY KEY (id),
	CONSTRAINT "billing_outbox_identifier_unique" UNIQUE (identifier),
	CONSTRAINT "billing_outbox_refund_id_unique" UNIQUE (refund_id),
	CONSTRAINT "billing_outbox_usage_id_unique" UNIQUE (usage_id),
	CONSTRAINT "billing_outbox_source" CHECK ((num_nonnulls(usage_id, refund_id) = 1))
);
--> statement-breakpoint
CREATE TABLE "public"."billing_rate_snapshots" (
	"id" bigserial NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"config_hash" text NOT NULL,
	"policy_version" text NOT NULL,
	"unit_scale" integer NOT NULL,
	"markup_bps" integer NOT NULL,
	"meter_event_name" text NOT NULL,
	"model_rates" jsonb NOT NULL,
	"vcpu_units_per_second" integer NOT NULL,
	"gib_units_per_second" integer NOT NULL,
	CONSTRAINT "billing_rate_snapshots_pkey" PRIMARY KEY (id),
	CONSTRAINT "billing_rate_snapshots_config_hash_unique" UNIQUE (config_hash)
);
--> statement-breakpoint
CREATE TABLE "public"."billing_refunds" (
	"id" bigserial NOT NULL,
	"org_id" bigint NOT NULL,
	"admin_user_id" bigint,
	"reason" text NOT NULL,
	"units" bigint NOT NULL,
	"unit_scale" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_refunds_pkey" PRIMARY KEY (id)
);
--> statement-breakpoint
CREATE TABLE "public"."billing_webhook_events" (
	"id" text NOT NULL,
	"type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_webhook_events_pkey" PRIMARY KEY (id)
);
--> statement-breakpoint
CREATE TABLE "public"."credentials" (
	"id" uuid NOT NULL,
	"org_id" bigint NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"auth" text NOT NULL,
	"endpoint" text,
	"secret" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"max_sandboxes" integer,
	"max_builds" integer,
	"models" text[],
	"resource_limits" jsonb,
	CONSTRAINT "credentials_pkey" PRIMARY KEY (id)
);
--> statement-breakpoint
CREATE TABLE "public"."evaluation_records" (
	"path" text NOT NULL,
	"version" integer NOT NULL,
	"sealed" text NOT NULL,
	CONSTRAINT "evaluation_records_pkey" PRIMARY KEY (path)
);
--> statement-breakpoint
CREATE TABLE "public"."evaluation_summaries" (
	"repo_id" bigint NOT NULL,
	"id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"body" text NOT NULL,
	CONSTRAINT "evaluation_summaries_repo_id_id_pk" PRIMARY KEY (repo_id, id)
);
--> statement-breakpoint
CREATE TABLE "public"."gateway_requests" (
	"request_id" text NOT NULL,
	"org_id" bigint NOT NULL,
	"credential_id" text NOT NULL,
	"model" text NOT NULL,
	"tags" jsonb NOT NULL,
	"status" text NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"cache_read_tokens" integer,
	"cache_write_tokens" integer,
	"cost_usd" double precision,
	"cost_source" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gateway_requests_pkey" PRIMARY KEY (request_id)
);
--> statement-breakpoint
CREATE TABLE "public"."generation_batches" (
	"run_id" text NOT NULL,
	"state" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "generation_batches_pkey" PRIMARY KEY (run_id)
);
--> statement-breakpoint
CREATE TABLE "public"."generation_usage" (
	"id" bigserial NOT NULL,
	"run_id" text NOT NULL,
	"org_id" bigint NOT NULL,
	"stage" text NOT NULL,
	"managed" boolean NOT NULL,
	"provider" text,
	"model" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"cache_read_tokens" integer,
	"cache_write_tokens" integer,
	"model_cost_usd" double precision,
	"sandbox_seconds" integer NOT NULL,
	"sandbox_cost_usd" double precision,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"managed_model" boolean DEFAULT false NOT NULL,
	"managed_sandbox" boolean DEFAULT false NOT NULL,
	"rate_snapshot_id" bigint,
	"model_billable_units" bigint DEFAULT 0 NOT NULL,
	"sandbox_billable_units" bigint DEFAULT 0 NOT NULL,
	"sandbox_id" text,
	CONSTRAINT "generation_usage_pkey" PRIMARY KEY (id)
);
--> statement-breakpoint
CREATE TABLE "public"."github_connections" (
	"github_id" bigint NOT NULL,
	"org_id" bigint NOT NULL,
	"login" text NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_connections_pkey" PRIMARY KEY (github_id)
);
--> statement-breakpoint
CREATE TABLE "public"."group_summaries" (
	"group_id" bigint NOT NULL,
	"id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"body" text NOT NULL,
	CONSTRAINT "group_summaries_group_id_id_pk" PRIMARY KEY (group_id, id)
);
--> statement-breakpoint
CREATE TABLE "public"."org_billing" (
	"org_id" bigint NOT NULL,
	"stripe_customer_id" text,
	"stripe_subscription_id" text,
	"status" text DEFAULT 'none'::text NOT NULL,
	"cancel_at_period_end" boolean DEFAULT false NOT NULL,
	"current_period_end" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_billing_pkey" PRIMARY KEY (org_id),
	CONSTRAINT "org_billing_stripe_customer_id_unique" UNIQUE (stripe_customer_id)
);
--> statement-breakpoint
CREATE TABLE "public"."org_invites" (
	"id" bigserial NOT NULL,
	"org_id" bigint NOT NULL,
	"github_login" text NOT NULL,
	"role" text NOT NULL,
	"invited_by" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_invites_pkey" PRIMARY KEY (id)
);
--> statement-breakpoint
CREATE TABLE "public"."org_members" (
	"org_id" bigint NOT NULL,
	"user_id" bigint NOT NULL,
	"role" text NOT NULL,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source" text DEFAULT 'github'::text NOT NULL,
	"invited" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "public"."orgs" (
	"id" bigserial NOT NULL,
	"login" text NOT NULL,
	"kind" text NOT NULL,
	"name" text,
	"avatar_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "orgs_pkey" PRIMARY KEY (id)
);
--> statement-breakpoint
CREATE TABLE "public"."registry_grants" (
	"id" uuid NOT NULL,
	"label" text NOT NULL,
	"task_ids" jsonb NOT NULL,
	"images" jsonb NOT NULL,
	"with_verifier" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "registry_grants_pkey" PRIMARY KEY (id)
);
--> statement-breakpoint
CREATE TABLE "public"."releases" (
	"id" uuid NOT NULL,
	"org_id" bigint NOT NULL,
	"github_repo_id" bigint,
	"full_name" text NOT NULL,
	"publisher_login" text NOT NULL,
	"predecessor_id" uuid,
	"released_by" bigint NOT NULL,
	"released_by_login" text NOT NULL,
	"released_at" timestamp with time zone DEFAULT now() NOT NULL,
	"withdrawn_at" timestamp with time zone,
	"withdrawn_by_login" text,
	"hash" text NOT NULL,
	"payload" jsonb NOT NULL,
	"detail" jsonb NOT NULL,
	"group_id" bigint,
	"benchmark_id" bigint,
	CONSTRAINT "releases_pkey" PRIMARY KEY (id),
	CONSTRAINT "releases_line_predecessor" UNIQUE NULLS NOT DISTINCT (org_id, github_repo_id, group_id, benchmark_id, predecessor_id),
	CONSTRAINT "releases_line" CHECK ((num_nonnulls(github_repo_id, group_id, benchmark_id) = 1))
);
--> statement-breakpoint
CREATE TABLE "public"."repo_runs" (
	"repo_id" bigint NOT NULL,
	"run_id" text NOT NULL,
	"attached_by" bigint NOT NULL,
	"attached_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "public"."repos" (
	"id" bigserial NOT NULL,
	"org_id" bigint NOT NULL,
	"github_id" bigint,
	"full_name" text NOT NULL,
	"default_branch" text NOT NULL,
	"private" boolean DEFAULT false NOT NULL,
	"continuous" boolean DEFAULT false NOT NULL,
	"connected_by" bigint NOT NULL,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"agent_minutes" integer DEFAULT 40 NOT NULL,
	"kind" text DEFAULT 'github'::text NOT NULL,
	CONSTRAINT "repos_pkey" PRIMARY KEY (id),
	CONSTRAINT "repos_kind_identity" CHECK ((((kind = 'github'::text) AND (github_id IS NOT NULL)) OR ((kind = 'eval'::text) AND (github_id IS NULL))))
);
--> statement-breakpoint
CREATE TABLE "public"."repository_groups" (
	"id" bigserial NOT NULL,
	"org_id" bigint NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT ''::text NOT NULL,
	"repository_ids" jsonb NOT NULL,
	"updated_by_login" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"logo" text,
	CONSTRAINT "repository_groups_pkey" PRIMARY KEY (id)
);
--> statement-breakpoint
CREATE TABLE "public"."run_batches" (
	"id" uuid NOT NULL,
	"org_id" bigint NOT NULL,
	"repo_id" bigint,
	"signature" text NOT NULL,
	"inputs" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"benchmark_id" bigint,
	"group_id" bigint,
	CONSTRAINT "run_batches_pkey" PRIMARY KEY (id),
	CONSTRAINT "run_batches_scope" CHECK ((num_nonnulls(repo_id, benchmark_id, group_id) = 1))
);
--> statement-breakpoint
CREATE TABLE "public"."saved_harnesses" (
	"id" bigserial NOT NULL,
	"org_id" bigint NOT NULL,
	"name" text NOT NULL,
	"changes" jsonb NOT NULL,
	"created_by" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_harnesses_pkey" PRIMARY KEY (id)
);
--> statement-breakpoint
CREATE TABLE "public"."task_environments" (
	"id" bigserial NOT NULL,
	"repo_id" bigint NOT NULL,
	"name" text NOT NULL,
	"changes" jsonb,
	"created_by" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "task_environments_pkey" PRIMARY KEY (id)
);
--> statement-breakpoint
CREATE TABLE "public"."task_variants" (
	"id" bigserial NOT NULL,
	"environment_id" bigint NOT NULL,
	"parent_id" bigint NOT NULL,
	"repo_id" bigint NOT NULL,
	"run_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"task_id" text NOT NULL,
	"pipeline_status" text NOT NULL,
	"stage" text NOT NULL,
	"reason" text,
	"bundle_key" text,
	"images" jsonb,
	"workflow_id" text,
	"started_by" bigint,
	"started_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_variants_pkey" PRIMARY KEY (id)
);
--> statement-breakpoint
CREATE TABLE "public"."tasks" (
	"id" bigserial NOT NULL,
	"repo_id" bigint NOT NULL,
	"run_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"task_id" text NOT NULL,
	"source_pr" integer,
	"source_url" text,
	"difficulty" text NOT NULL,
	"pipeline_status" text NOT NULL,
	"stage" text NOT NULL,
	"round" integer,
	"reason" text,
	"bundle_key" text,
	"definition" jsonb,
	"review_decision" text,
	"review_note" text,
	"reviewed_by" bigint,
	"reviewed_at" timestamp with time zone,
	"workflow_id" text,
	"started_by" bigint,
	"started_at" timestamp with time zone,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"images" jsonb,
	"revised_from" bigint,
	"feedback" text,
	"base_commit" text,
	"title" text,
	"source_prs" integer[],
	CONSTRAINT "tasks_pkey" PRIMARY KEY (id)
);
--> statement-breakpoint
CREATE TABLE "public"."users" (
	"id" bigserial NOT NULL,
	"github_id" bigint NOT NULL,
	"login" text NOT NULL,
	"name" text,
	"avatar_url" text,
	"github_token" text NOT NULL,
	"github_scopes" text DEFAULT ''::text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_pkey" PRIMARY KEY (id),
	CONSTRAINT "users_github_id_unique" UNIQUE (github_id)
);
--> statement-breakpoint
ALTER TABLE "public"."api_keys" ADD CONSTRAINT "api_keys_user_id_users_id_fk" FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."benchmark_summaries" ADD CONSTRAINT "benchmark_summaries_benchmark_id_benchmarks_id_fk" FOREIGN KEY (benchmark_id) REFERENCES benchmarks(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."benchmarks" ADD CONSTRAINT "benchmarks_added_by_users_id_fk" FOREIGN KEY (added_by) REFERENCES users(id);
--> statement-breakpoint
ALTER TABLE "public"."benchmarks" ADD CONSTRAINT "benchmarks_org_id_orgs_id_fk" FOREIGN KEY (org_id) REFERENCES orgs(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."billing_credit_grants" ADD CONSTRAINT "billing_credit_grants_target_org_id_orgs_id_fk" FOREIGN KEY (target_org_id) REFERENCES orgs(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "public"."billing_outbox" ADD CONSTRAINT "billing_outbox_refund_id_billing_refunds_id_fk" FOREIGN KEY (refund_id) REFERENCES billing_refunds(id);
--> statement-breakpoint
ALTER TABLE "public"."billing_outbox" ADD CONSTRAINT "billing_outbox_usage_id_generation_usage_id_fk" FOREIGN KEY (usage_id) REFERENCES generation_usage(id);
--> statement-breakpoint
ALTER TABLE "public"."billing_refunds" ADD CONSTRAINT "billing_refunds_org_id_orgs_id_fk" FOREIGN KEY (org_id) REFERENCES orgs(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "public"."evaluation_summaries" ADD CONSTRAINT "evaluation_summaries_repo_id_repos_id_fk" FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."generation_usage" ADD CONSTRAINT "generation_usage_rate_snapshot_id_billing_rate_snapshots_id_fk" FOREIGN KEY (rate_snapshot_id) REFERENCES billing_rate_snapshots(id);
--> statement-breakpoint
ALTER TABLE "public"."github_connections" ADD CONSTRAINT "github_connections_org_id_orgs_id_fk" FOREIGN KEY (org_id) REFERENCES orgs(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."group_summaries" ADD CONSTRAINT "group_summaries_group_id_repository_groups_id_fk" FOREIGN KEY (group_id) REFERENCES repository_groups(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."org_billing" ADD CONSTRAINT "org_billing_org_id_orgs_id_fk" FOREIGN KEY (org_id) REFERENCES orgs(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."org_invites" ADD CONSTRAINT "org_invites_invited_by_users_id_fk" FOREIGN KEY (invited_by) REFERENCES users(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "public"."org_invites" ADD CONSTRAINT "org_invites_org_id_orgs_id_fk" FOREIGN KEY (org_id) REFERENCES orgs(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."org_members" ADD CONSTRAINT "org_members_org_id_orgs_id_fk" FOREIGN KEY (org_id) REFERENCES orgs(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."org_members" ADD CONSTRAINT "org_members_user_id_users_id_fk" FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."repo_runs" ADD CONSTRAINT "repo_runs_attached_by_users_id_fk" FOREIGN KEY (attached_by) REFERENCES users(id);
--> statement-breakpoint
ALTER TABLE "public"."repo_runs" ADD CONSTRAINT "repo_runs_repo_id_repos_id_fk" FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."repos" ADD CONSTRAINT "repos_connected_by_users_id_fk" FOREIGN KEY (connected_by) REFERENCES users(id);
--> statement-breakpoint
ALTER TABLE "public"."repos" ADD CONSTRAINT "repos_org_id_orgs_id_fk" FOREIGN KEY (org_id) REFERENCES orgs(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."repository_groups" ADD CONSTRAINT "repository_groups_org_id_orgs_id_fk" FOREIGN KEY (org_id) REFERENCES orgs(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."saved_harnesses" ADD CONSTRAINT "saved_harnesses_created_by_users_id_fk" FOREIGN KEY (created_by) REFERENCES users(id);
--> statement-breakpoint
ALTER TABLE "public"."saved_harnesses" ADD CONSTRAINT "saved_harnesses_org_id_orgs_id_fk" FOREIGN KEY (org_id) REFERENCES orgs(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."task_environments" ADD CONSTRAINT "task_environments_created_by_users_id_fk" FOREIGN KEY (created_by) REFERENCES users(id);
--> statement-breakpoint
ALTER TABLE "public"."task_environments" ADD CONSTRAINT "task_environments_repo_id_repos_id_fk" FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."task_variants" ADD CONSTRAINT "task_variants_environment_id_task_environments_id_fk" FOREIGN KEY (environment_id) REFERENCES task_environments(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."task_variants" ADD CONSTRAINT "task_variants_parent_id_tasks_id_fk" FOREIGN KEY (parent_id) REFERENCES tasks(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."task_variants" ADD CONSTRAINT "task_variants_repo_id_repos_id_fk" FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."task_variants" ADD CONSTRAINT "task_variants_started_by_users_id_fk" FOREIGN KEY (started_by) REFERENCES users(id);
--> statement-breakpoint
ALTER TABLE "public"."tasks" ADD CONSTRAINT "tasks_repo_id_repos_id_fk" FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."tasks" ADD CONSTRAINT "tasks_reviewed_by_users_id_fk" FOREIGN KEY (reviewed_by) REFERENCES users(id);
--> statement-breakpoint
ALTER TABLE "public"."tasks" ADD CONSTRAINT "tasks_revised_from_tasks_id_fk" FOREIGN KEY (revised_from) REFERENCES tasks(id);
--> statement-breakpoint
ALTER TABLE "public"."tasks" ADD CONSTRAINT "tasks_started_by_users_id_fk" FOREIGN KEY (started_by) REFERENCES users(id);
--> statement-breakpoint
CREATE INDEX api_keys_user_id ON public.api_keys USING btree (user_id);
--> statement-breakpoint
CREATE UNIQUE INDEX benchmarks_org_name ON public.benchmarks USING btree (org_id, name);
--> statement-breakpoint
CREATE INDEX billing_outbox_delivery ON public.billing_outbox USING btree (status, next_attempt_at);
--> statement-breakpoint
CREATE INDEX credentials_org ON public.credentials USING btree (org_id);
--> statement-breakpoint
CREATE INDEX gateway_requests_org_created ON public.gateway_requests USING btree (org_id, created_at);
--> statement-breakpoint
CREATE INDEX gateway_requests_trial ON public.gateway_requests USING btree (((tags ->> 'trial'::text)));
--> statement-breakpoint
CREATE INDEX generation_usage_run_id ON public.generation_usage USING btree (run_id);
--> statement-breakpoint
CREATE UNIQUE INDEX generation_usage_sandbox_id ON public.generation_usage USING btree (sandbox_id);
--> statement-breakpoint
CREATE INDEX github_connections_org_id ON public.github_connections USING btree (org_id);
--> statement-breakpoint
CREATE INDEX org_invites_login ON public.org_invites USING btree (lower(github_login));
--> statement-breakpoint
CREATE UNIQUE INDEX org_invites_org_login ON public.org_invites USING btree (org_id, lower(github_login));
--> statement-breakpoint
CREATE UNIQUE INDEX org_members_pk ON public.org_members USING btree (org_id, user_id);
--> statement-breakpoint
CREATE INDEX org_members_user_id ON public.org_members USING btree (user_id);
--> statement-breakpoint
CREATE UNIQUE INDEX orgs_login ON public.orgs USING btree (lower(login));
--> statement-breakpoint
CREATE INDEX releases_full_name ON public.releases USING btree (lower(full_name));
--> statement-breakpoint
CREATE INDEX releases_group ON public.releases USING btree (group_id);
--> statement-breakpoint
CREATE INDEX releases_line_time ON public.releases USING btree (org_id, github_repo_id, released_at);
--> statement-breakpoint
CREATE UNIQUE INDEX repo_runs_pk ON public.repo_runs USING btree (repo_id, run_id);
--> statement-breakpoint
CREATE UNIQUE INDEX repos_org_eval_name ON public.repos USING btree (org_id, lower(full_name)) WHERE (kind = 'eval'::text);
--> statement-breakpoint
CREATE UNIQUE INDEX repos_org_github_id ON public.repos USING btree (org_id, github_id);
--> statement-breakpoint
CREATE INDEX repos_org_id ON public.repos USING btree (org_id);
--> statement-breakpoint
CREATE UNIQUE INDEX repository_groups_org_slug ON public.repository_groups USING btree (org_id, slug);
--> statement-breakpoint
CREATE INDEX run_batches_benchmark ON public.run_batches USING btree (benchmark_id);
--> statement-breakpoint
CREATE INDEX run_batches_group ON public.run_batches USING btree (group_id);
--> statement-breakpoint
CREATE INDEX run_batches_repo ON public.run_batches USING btree (repo_id);
--> statement-breakpoint
CREATE UNIQUE INDEX saved_harnesses_org_name ON public.saved_harnesses USING btree (org_id, lower(name));
--> statement-breakpoint
CREATE INDEX task_environments_repo_id ON public.task_environments USING btree (repo_id);
--> statement-breakpoint
CREATE INDEX task_variants_environment_id ON public.task_variants USING btree (environment_id);
--> statement-breakpoint
CREATE INDEX task_variants_parent_id ON public.task_variants USING btree (parent_id);
--> statement-breakpoint
CREATE INDEX task_variants_repo_id ON public.task_variants USING btree (repo_id);
--> statement-breakpoint
CREATE UNIQUE INDEX task_variants_run_candidate ON public.task_variants USING btree (run_id, candidate_id);
--> statement-breakpoint
CREATE UNIQUE INDEX task_variants_workflow_id ON public.task_variants USING btree (workflow_id);
--> statement-breakpoint
CREATE INDEX tasks_repo_id ON public.tasks USING btree (repo_id);
--> statement-breakpoint
CREATE INDEX tasks_repo_pr ON public.tasks USING btree (repo_id, source_pr);
--> statement-breakpoint
CREATE INDEX tasks_revised_from ON public.tasks USING btree (revised_from);
--> statement-breakpoint
CREATE UNIQUE INDEX tasks_run_candidate ON public.tasks USING btree (run_id, candidate_id);
--> statement-breakpoint
CREATE UNIQUE INDEX tasks_workflow_id ON public.tasks USING btree (workflow_id);
--> statement-breakpoint
CREATE INDEX users_login ON public.users USING btree (login);
