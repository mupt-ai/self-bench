import { bigint, index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { LocalAttempt } from "../contracts/local-generation.js";
import { orgs, repos, users } from "./core-schema.js";

export const localGenerationRuns = pgTable("local_generation_runs", {
  runId: text("run_id").primaryKey(),
  orgId: bigint("org_id", { mode: "number" })
    .notNull()
    .references(() => orgs.id, { onDelete: "cascade" }),
  repoId: bigint("repo_id", { mode: "number" })
    .notNull()
    .references(() => repos.id, { onDelete: "cascade" }),
  owner: bigint("owner", { mode: "number" })
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
});

export const localGenerationAttempts = pgTable(
  "local_generation_attempts",
  {
    id: uuid("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => localGenerationRuns.runId, { onDelete: "cascade" }),
    job: jsonb("job").$type<LocalAttempt>(),
    workerUntil: timestamp("worker_until", { withTimezone: true }).notNull(),
    deadline: timestamp("deadline", { withTimezone: true }).notNull(),
    keyId: bigint("key_id", { mode: "number" }),
    lease: uuid("lease"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    result: jsonb("result"),
  },
  (table) => [index("local_generation_attempts_run").on(table.runId)],
);
