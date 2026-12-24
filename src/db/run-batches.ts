import { isDeepStrictEqual } from "node:util";
import { count, desc, eq } from "drizzle-orm";
import type { EvaluationInput } from "../contracts/evaluation.js";
import { type EvaluationScope, scopeOf, withBatchId } from "../contracts/evaluation-scope.js";
import { BadRequestError } from "../lib/http-error.js";
import type { Database } from "./client.js";
import { benchmarks, runBatches } from "./schema.js";
import { scopeTables } from "./scope-tables.js";

/** A saved evaluation batch: the expanded per-model inputs the worker runs. */
export interface RunBatchRecord {
  id: string;
  orgId: number;
  /** The repository or benchmark whose evaluations it runs. */
  scope: EvaluationScope;
  createdAt: string;
  signature: string;
  inputs: EvaluationInput[];
}

export function createRunBatchStore(db: Database) {
  const record = (row: typeof runBatches.$inferSelect): RunBatchRecord => ({
    id: row.id,
    orgId: row.orgId,
    scope: scopeOf({
      ...(row.repoId === null ? {} : { repoId: row.repoId }),
      ...(row.benchmarkId === null ? {} : { benchmarkId: row.benchmarkId }),
      ...(row.groupId === null ? {} : { groupId: row.groupId }),
    }),
    createdAt: row.createdAt.toISOString(),
    signature: row.signature,
    inputs: (row.inputs as EvaluationInput[]).map(withBatchId),
  });
  const find = async (id: string): Promise<RunBatchRecord | undefined> => {
    const [row] = await db.select().from(runBatches).where(eq(runBatches.id, id));
    return row ? record(row) : undefined;
  };
  return {
    find,
    async listForScope(scope: EvaluationScope): Promise<RunBatchRecord[]> {
      const { batch, id } = scopeTables(scope);
      const rows = await db
        .select()
        .from(runBatches)
        .where(eq(batch, id))
        .orderBy(desc(runBatches.createdAt));
      return rows.map(record);
    },
    async listForOrg(orgId: number): Promise<RunBatchRecord[]> {
      return (await db.select().from(runBatches).where(eq(runBatches.orgId, orgId))).map(record);
    },
    async countForOrg(orgId: number): Promise<number> {
      const [total] = await db
        .select({ value: count() })
        .from(runBatches)
        .where(eq(runBatches.orgId, orgId));
      return total?.value ?? 0;
    },
    /**
     * Replaces the saved input of the evaluation `input.id`, the reservation its trials must
     * match (credentialExecution), leaving the batch's other evaluations as they are. Re-grading
     * against a task's current version rewrites its tasks, and one that names other credentials
     * rewrites those, as do changed grading hosts. It applies only while the saved ones are still
     * `replacing`'s, and says whether it did, so concurrent re-grades don't overwrite one another.
     */
    async updateInput(
      id: string,
      input: EvaluationInput,
      replacing: EvaluationInput,
    ): Promise<boolean> {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .select({ inputs: runBatches.inputs })
          .from(runBatches)
          .where(eq(runBatches.id, id))
          .for("update");
        const entries = (row?.inputs ?? []) as EvaluationInput[];
        const saved = entries.find((entry) => entry.id === input.id);
        if (
          !saved ||
          !isDeepStrictEqual(saved.tasks, replacing.tasks) ||
          !isDeepStrictEqual(saved.credentials, replacing.credentials) ||
          !isDeepStrictEqual(saved.gradingHosts, replacing.gradingHosts)
        )
          return false;
        const inputs = entries.map((entry) => (entry === saved ? input : entry));
        await tx.update(runBatches).set({ inputs }).where(eq(runBatches.id, id));
        return true;
      });
    },
    /** Inserts once; a concurrent insert of the same ID returns the stored record. */
    async insert(value: RunBatchRecord): Promise<RunBatchRecord> {
      const { scope, ...fields } = value;
      const { repoId = null, benchmarkId = null, groupId = null } = scopeOf(scope);
      const save = (client: Database) =>
        client
          .insert(runBatches)
          .values({ ...fields, repoId, benchmarkId, groupId, createdAt: new Date(value.createdAt) })
          .onConflictDoNothing()
          .returning();
      // Hold the benchmark until the new batch is visible to a concurrent removal.
      const [row] =
        benchmarkId === null
          ? await save(db)
          : await db.transaction(async (tx) => {
              const [current] = await tx
                .select({ orgId: benchmarks.orgId })
                .from(benchmarks)
                .where(eq(benchmarks.id, benchmarkId))
                .for("share");
              if (current?.orgId !== value.orgId)
                throw new BadRequestError("Benchmark is no longer available");
              return save(tx);
            });
      if (row) return record(row);
      const existing = await find(value.id);
      if (!existing) throw new Error("Batch could not be saved");
      return existing;
    },
  };
}
export type RunBatchStore = ReturnType<typeof createRunBatchStore>;
