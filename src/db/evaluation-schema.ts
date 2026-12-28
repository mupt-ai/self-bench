import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { FailureSummary, TokenUsage } from "../contracts/evaluation.js";
import { orgs, users } from "./core-schema.js";

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

/**
 * Evaluation runs owned by a repository, benchmark, or repository group. Mutable run and trial
 * state lives here in Postgres; object storage holds only immutable trial logs, transcripts, and
 * artifacts.
 */
export const evaluations = pgTable(
  "evaluations",
  {
    id: uuid("id").primaryKey(),
    repoId: bigint("repo_id", { mode: "number" }),
    benchmarkId: bigint("benchmark_id", { mode: "number" }),
    groupId: bigint("group_id", { mode: "number" }),
    batchId: uuid("batch_id"),
    revision: integer("revision").notNull().default(1),
    status: text("status", { enum: ["queued", "running", "completed", "failed"] }).notNull(),
    model: text("model").notNull(),
    modelName: text("model_name").notNull(),
    modelLabel: text("model_label").notNull(),
    sandbox: text("sandbox").notNull(),
    tenant: text("tenant").notNull(),
    startedBy: text("started_by").notNull(),
    datasetKey: text("dataset_key"),
    error: text("error"),
    createdAt: timestamptz("created_at").notNull(),
    finishedAt: timestamptz("finished_at"),
    deletedAt: timestamptz("deleted_at"),
    deletedBy: text("deleted_by"),
    /** Immutable run configuration (harnesses, thinking, condition, subagent, router, pricing, limits, credentials). */
    config: jsonb("config").$type<Record<string, unknown>>().notNull(),
    /** False only for rows migrated from legacy summaries until their snapshot artifacts/logs are hydrated once. */
    hydrated: boolean("hydrated").notNull().default(true),
  },
  (table) => [
    index("evaluations_repo_created").on(table.repoId, table.createdAt),
    index("evaluations_benchmark_created").on(table.benchmarkId, table.createdAt),
    index("evaluations_group_created").on(table.groupId, table.createdAt),
    index("evaluations_running")
      .on(table.id)
      .where(sql`${table.status} = 'running' and ${table.deletedAt} is null`),
    index("evaluations_batch").on(table.batchId),
    check(
      "evaluations_scope",
      sql`num_nonnulls(${table.repoId}, ${table.benchmarkId}, ${table.groupId}) = 1`,
    ),
  ],
);

/** One trial of an evaluation: one task run under one harness. */
export const trials = pgTable(
  "trials",
  {
    evaluationId: uuid("evaluation_id")
      .notNull()
      .references(() => evaluations.id, { onDelete: "cascade" }),
    trialIndex: integer("trial_index").notNull(),
    taskId: text("task_id").notNull(),
    runId: text("run_id").notNull(),
    /** Harness identifier kept as plain text so custom/BYO harnesses need no schema changes. */
    harness: text("harness").notNull(),
    status: text("status", { enum: ["queued", "running", "completed", "failed"] }).notNull(),
    /** Active attempt ID holding this trial; null when queued or released. */
    claim: uuid("claim"),
    rewards: jsonb("rewards").$type<Record<string, number>>().notNull().default({}),
    error: text("error"),
    startedAt: timestamptz("started_at"),
    solverStartedAt: timestamptz("solver_started_at"),
    agentStartedAt: timestamptz("agent_started_at"),
    agentFinishedAt: timestamptz("agent_finished_at"),
    /**
     * The grading attempt allowed to call a private subscription judge, until `judgeGrantUntil`:
     * opened just before a verifier runs and closed after it (evaluation-judge-grants.ts).
     */
    judgeGrant: uuid("judge_grant"),
    judgeGrantUntil: timestamptz("judge_grant_until"),
    finishedAt: timestamptz("finished_at"),
    apiCostUsd: doublePrecision("api_cost_usd"),
    billedCostUsd: doublePrecision("billed_cost_usd"),
    costSource: text("cost_source"),
    tokenUsage: jsonb("token_usage").$type<TokenUsage>(),
    failureSummary: jsonb("failure_summary").$type<FailureSummary>(),
    artifacts: jsonb("artifacts").$type<string[]>().notNull().default([]),
    /** Object storage key of immutable `{ log, steps }` JSON; null when empty. */
    outputKey: text("output_key"),
    /** Sparse optional flags and extension fields (timeouts, cyberBlocked, rubric, archive keys, etc.). */
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
  },
  (table) => [
    primaryKey({ columns: [table.evaluationId, table.trialIndex] }),
    index("trials_task").on(table.runId, table.taskId),
  ],
);

/** Audit log of every worker attempt that claimed a trial. */
export const trialAttempts = pgTable(
  "trial_attempts",
  {
    id: uuid("id").primaryKey(),
    evaluationId: uuid("evaluation_id").notNull(),
    trialIndex: integer("trial_index").notNull(),
    attemptNumber: integer("attempt_number").notNull(),
    status: text("status", {
      enum: ["claimed", "solving", "completed", "failed", "requeued", "superseded"],
    }).notNull(),
    error: text("error"),
    claimedAt: timestamptz("claimed_at").notNull(),
    solverStartedAt: timestamptz("solver_started_at"),
    finishedAt: timestamptz("finished_at"),
  },
  (table) => [
    foreignKey({
      columns: [table.evaluationId, table.trialIndex],
      foreignColumns: [trials.evaluationId, trials.trialIndex],
      name: "trial_attempts_trial_fk",
    }).onDelete("cascade"),
    index("trial_attempts_trial").on(table.evaluationId, table.trialIndex, table.attemptNumber),
  ],
);

/**
 * A Harbor registry dataset an org added to run models on, apart from any repository: a box on the
 * Benchmarks page, with its own runs and results. A worker downloads, checks and freezes `name` at
 * `ref` when it is added, and every batch runs those frozen tasks.
 */
export const benchmarks = pgTable(
  "benchmarks",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    orgId: bigint("org_id", { mode: "number" })
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    /** The registry package, `org/name`. */
    name: text("name").notNull(),
    /** A tag, revision, or `sha256:` digest; `latest` follows the dataset's newest version. */
    ref: text("ref").notNull(),
    /** How many tasks it had when added and checked. */
    tasks: integer("tasks").notNull(),
    /** Those tasks, frozen when added (FrozenTask[]), for the Dataset tab and its task pages. */
    taskList: jsonb("task_list").notNull(),
    /**
     * `adding` while a worker downloads and checks its tasks (selfBenchBenchmarkAddWorkflow),
     * then `ready`, or `failed` with `error` saying why.
     */
    status: text("status", { enum: ["adding", "ready", "failed"] })
      .notNull()
      .default("ready"),
    error: text("error"),
    addedBy: bigint("added_by", { mode: "number" })
      .notNull()
      .references(() => users.id),
    addedAt: timestamptz("added_at").notNull().defaultNow(),
  },
  (table) => [uniqueIndex("benchmarks_org_name").on(table.orgId, table.name)],
);
