import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  doublePrecision,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { ReviewRunSelection } from "../code-review/run/contracts.js";
import type { ValidationBenchRun } from "../code-review/store.js";
import { orgs, repos, users } from "./core-schema.js";

export const reviewRunJobs = pgTable(
  "review_run_jobs",
  {
    id: uuid().primaryKey(),
    orgId: bigint("org_id", { mode: "number" })
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    repoId: bigint("repo_id", { mode: "number" })
      .notNull()
      .references(() => repos.id, { onDelete: "cascade" }),
    userId: bigint("user_id", { mode: "number" })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    userGithubId: bigint("user_github_id", { mode: "number" }).notNull(),
    githubRepoId: bigint("github_repo_id", { mode: "number" }).notNull(),
    repository: text().notNull(),
    selection: jsonb().$type<ReviewRunSelection>().notNull(),
    revision: text().notNull(),
    fingerprint: text().notNull(),
    status: text({ enum: ["queued", "running", "completed", "failed"] }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    knownCostUsd: doublePrecision("known_cost_usd").notNull().default(0),
    costUnknown: boolean("cost_unknown").notNull().default(false),
    error: text(),
    result: jsonb().$type<ValidationBenchRun>(),
  },
  (table) => [
    uniqueIndex("review_run_jobs_active")
      .on(table.orgId, table.repoId, table.userId)
      .where(sql`${table.status} in ('queued', 'running')`),
    index("review_run_jobs_results")
      .on(table.orgId, table.repoId, table.createdAt)
      .where(sql`${table.status} = 'completed'`),
    index("review_run_jobs_recent").on(table.orgId, table.repoId, table.userId, table.createdAt),
  ],
);
