import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { AGENT_MINUTES } from "../contracts/agent-limit.js";
import type { TaskImages } from "../contracts/index.js";

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const evaluationRecords = pgTable("evaluation_records", {
  path: text("path").primaryKey(),
  version: integer("version").notNull(),
  sealed: text("sealed").notNull(),
});

/** A batch of runs started together: the expanded per-model inputs the worker runs. */
export const runBatches = pgTable(
  "run_batches",
  {
    id: uuid("id").primaryKey(),
    orgId: bigint("org_id", { mode: "number" }).notNull(),
    /** The repository whose tasks it runs, or else the benchmark (benchmarks table). */
    repoId: bigint("repo_id", { mode: "number" }),
    benchmarkId: bigint("benchmark_id", { mode: "number" }),
    groupId: bigint("group_id", { mode: "number" }),
    signature: text("signature").notNull(),
    inputs: jsonb("inputs").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("run_batches_repo").on(table.repoId),
    index("run_batches_benchmark").on(table.benchmarkId),
    index("run_batches_group").on(table.groupId),
    check(
      "run_batches_scope",
      sql`num_nonnulls(${table.repoId}, ${table.benchmarkId}, ${table.groupId}) = 1`,
    ),
  ],
);

/** GitHub accounts that have signed in. The token is sealed; a database read alone is useless. */
export const users = pgTable(
  "users",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    githubId: bigint("github_id", { mode: "number" }).notNull().unique(),
    login: text("login").notNull(),
    name: text("name"),
    avatarUrl: text("avatar_url"),
    githubToken: text("github_token").notNull(),
    githubScopes: text("github_scopes").notNull().default(""),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    lastSeenAt: timestamptz("last_seen_at").notNull().defaultNow(),
  },
  (table) => [index("users_login").on(table.login)],
);

/**
 * A workspace: SelfBench's own tenant. `login` is its slug (unique, case-insensitive), the name
 * it is addressed by in the app, the CLI, and its public releases. A personal workspace
 * (`kind` "user") is made for every user at sign-in; GitHub accounts are attached separately, as
 * `github_connections`.
 */
export const orgs = pgTable(
  "orgs",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    login: text("login").notNull(),
    kind: text("kind", { enum: ["org", "user"] }).notNull(),
    name: text("name"),
    avatarUrl: text("avatar_url"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [uniqueIndex("orgs_login").on(sql`lower(${table.login})`)],
);

/**
 * A repository connected to a tenant; tasks accumulate under it as pull requests merge. An eval
 * (`kind` "eval") is an org's own collection of workspace scenarios with no GitHub repository
 * behind it: it has no GitHub id, and its full name is `evals/<slug>` (EVAL_OWNER).
 */
export const repos = pgTable(
  "repos",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    orgId: bigint("org_id", { mode: "number" })
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["github", "eval"] })
      .notNull()
      .default("github"),
    githubId: bigint("github_id", { mode: "number" }),
    fullName: text("full_name").notNull(),
    defaultBranch: text("default_branch").notNull(),
    private: boolean("private").notNull().default(false),
    /** Opt-in: keep building tasks as pull requests merge, rather than only on demand. */
    continuous: boolean("continuous").notNull().default(false),
    /** Listed under Code Generation (contracts/repo-lists.ts). */
    prBenchmark: boolean("pr_benchmark").notNull().default(true),
    /** Listed under Documentation Review, apart from Code Generation (contracts/repo-lists.ts). */
    docsCheck: boolean("docs_check").notNull().default(false),
    /** Listed under Code Review, apart from both (contracts/repo-lists.ts). */
    codeReview: boolean("code_review").notNull().default(false),
    /** How long a solver's agent may work on each task in this repo's evaluations. */
    agentMinutes: integer("agent_minutes").notNull().default(AGENT_MINUTES.default),
    /** Sites its tests may reach while graded, beyond what a task already may (grading-hosts.ts). */
    gradingHosts: text("grading_hosts").array().notNull().default(sql`ARRAY[]::text[]`),
    connectedBy: bigint("connected_by", { mode: "number" })
      .notNull()
      .references(() => users.id),
    connectedAt: timestamptz("connected_at").notNull().defaultNow(),
  },
  (table) => [
    index("repos_org_id").on(table.orgId),
    uniqueIndex("repos_org_github_id").on(table.orgId, table.githubId),
    uniqueIndex("repos_org_eval_name")
      .on(table.orgId, sql`lower(${table.fullName})`)
      .where(sql`${table.kind} = 'eval'`),
    check(
      "repos_kind_identity",
      sql`(${table.kind} = 'github' and ${table.githubId} is not null) or (${table.kind} = 'eval' and ${table.githubId} is null)`,
    ),
  ],
);

/** Repository ownership for batch generation, including batches with no candidates yet. */
export const repoRuns = pgTable(
  "repo_runs",
  {
    repoId: bigint("repo_id", { mode: "number" })
      .notNull()
      .references(() => repos.id, { onDelete: "cascade" }),
    runId: text("run_id").notNull(),
    attachedBy: bigint("attached_by", { mode: "number" })
      .notNull()
      .references(() => users.id),
    attachedAt: timestamptz("attached_at").notNull().defaultNow(),
  },
  (table) => [uniqueIndex("repo_runs_pk").on(table.repoId, table.runId)],
);

/** One row per candidate the pipeline processed; files and artifacts stay in the bucket. */
export const tasks = pgTable(
  "tasks",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    repoId: bigint("repo_id", { mode: "number" })
      .notNull()
      .references(() => repos.id, { onDelete: "cascade" }),
    runId: text("run_id").notNull(),
    candidateId: text("candidate_id").notNull(),
    /** The agent's name for the task; display only, it can change between rounds. */
    taskId: text("task_id").notNull(),
    /** (repo_id, source_pr) is the identity across runs. */
    sourcePr: integer("source_pr"),
    sourceUrl: text("source_url"),
    baseCommit: text("base_commit"),
    /** A scenario's or a feature's title; a pull request's task has its PR instead. */
    title: text("title"),
    /** A feature's merged pull requests, in merge order; a feature has no single source_pr. */
    sourcePrs: integer("source_prs").array(),
    difficulty: text("difficulty", { enum: ["easy", "medium", "hard"] }).notNull(),
    pipelineStatus: text("pipeline_status", {
      enum: ["in_progress", "accepted", "rejected", "infrastructure_failed"],
    }).notNull(),
    stage: text("stage").notNull(),
    round: integer("round"),
    reason: text("reason"),
    bundleKey: text("bundle_key"),
    definition: jsonb("definition").$type<Record<string, unknown>>(),
    /** The images the accepted task was checked on, by digest; every trial starts from them. */
    images: jsonb("images").$type<TaskImages>(),
    reviewDecision: text("review_decision", { enum: ["approve", "reject"] }),
    reviewNote: text("review_note"),
    reviewedBy: bigint("reviewed_by", { mode: "number" }).references(() => users.id),
    reviewedAt: timestamptz("reviewed_at"),
    /** Set when the site started this task itself. */
    workflowId: text("workflow_id"),
    startedBy: bigint("started_by", { mode: "number" }).references(() => users.id),
    startedAt: timestamptz("started_at"),
    /** Set when a person's feedback revised another task into this one. */
    revisedFrom: bigint("revised_from", { mode: "number" }).references((): AnyPgColumn => tasks.id),
    /** The feedback this revision addressed. */
    feedback: text("feedback"),
    /** Retained across sync and run detachment; artifacts and historical results stay intact. */
    deletedAt: timestamptz("deleted_at"),
    syncedAt: timestamptz("synced_at").notNull().defaultNow(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("tasks_run_candidate").on(table.runId, table.candidateId),
    uniqueIndex("tasks_workflow_id").on(table.workflowId),
    index("tasks_repo_id").on(table.repoId),
    index("tasks_repo_pr").on(table.repoId, table.sourcePr),
    index("tasks_revised_from").on(table.revisedFrom),
  ],
);

/** Personal API keys. Only a SHA-256 of the secret is stored; the secret is shown once at creation. */
export const apiKeys = pgTable(
  "api_keys",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: bigint("user_id", { mode: "number" })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** The first characters of the secret, so a key can be recognised without revealing it. */
    prefix: text("prefix").notNull(),
    keyHash: text("key_hash").notNull().unique(),
    scope: text("scope", { enum: ["read", "write"] }).notNull(),
    /** Whether a write key may run its owner's own My Subscriptions accounts. */
    subscriptions: boolean("subscriptions").notNull().default(false),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    lastUsedAt: timestamptz("last_used_at"),
    revokedAt: timestamptz("revoked_at"),
  },
  (table) => [index("api_keys_user_id").on(table.userId)],
);

/** Each batch's record, which its selfBenchBatchWorkflow writes and the batch page reads. */
export const generationBatches = pgTable("generation_batches", {
  runId: text("run_id").primaryKey(),
  state: jsonb("state").$type<import("../generation/batches/types.js").GenerationBatch>().notNull(),
  createdAt: timestamptz("created_at").notNull().defaultNow(),
  updatedAt: timestamptz("updated_at").notNull().defaultNow(),
});

/**
 * Public releases: append-only snapshots a workspace published for a public repository, a public
 * benchmark, or a repository group: its line (release-lines.ts). A line's current release is its newest row
 * not withdrawn. No foreign keys, so disconnecting a repository or deleting tasks never touches
 * what was published. `payload` is what the public API serves; `detail` is private.
 */
export const releases = pgTable(
  "releases",
  {
    id: uuid("id").primaryKey(),
    orgId: bigint("org_id", { mode: "number" }).notNull(),
    /** The repository a repository's line releases; null on a group's line. */
    githubRepoId: bigint("github_repo_id", { mode: "number" }),
    /** The repository group a group's line releases (repository_groups); null otherwise. */
    groupId: bigint("group_id", { mode: "number" }),
    /** The public benchmark a benchmark's line releases (benchmarks); null otherwise. */
    benchmarkId: bigint("benchmark_id", { mode: "number" }),
    /** The custom benchmark (a repo of kind eval) an eval's line releases; null otherwise. */
    evalRepoId: bigint("eval_repo_id", { mode: "number" }),
    /** The repository's `owner/name`, the benchmark's registry `org/name`, or the group's address. */
    fullName: text("full_name").notNull(),
    publisherLogin: text("publisher_login").notNull(),
    /** The line's head when this row was written; null for a line's first release. */
    predecessorId: uuid("predecessor_id"),
    releasedBy: bigint("released_by", { mode: "number" }).notNull(),
    releasedByLogin: text("released_by_login").notNull(),
    releasedAt: timestamptz("released_at").notNull().defaultNow(),
    withdrawnAt: timestamptz("withdrawn_at"),
    withdrawnByLogin: text("withdrawn_by_login"),
    /** SHA-256 over the published results; an identical release inserts no row. */
    hash: text("hash").notNull(),
    payload: jsonb("payload").notNull(),
    detail: jsonb("detail").notNull(),
  },
  (table) => [
    index("releases_line_time").on(table.orgId, table.githubRepoId, table.releasedAt),
    index("releases_full_name").on(sql`lower(${table.fullName})`),
    // Only one successor per row, and only one first release per line.
    unique("releases_line_predecessor")
      .on(
        table.orgId,
        table.githubRepoId,
        table.groupId,
        table.benchmarkId,
        table.evalRepoId,
        table.predecessorId,
      )
      .nullsNotDistinct(),
    index("releases_group").on(table.groupId),
    check(
      "releases_line",
      sql`num_nonnulls(${table.githubRepoId}, ${table.groupId}, ${table.benchmarkId}, ${table.evalRepoId}) = 1`,
    ),
  ],
);
