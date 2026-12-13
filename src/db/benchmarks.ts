import { and, asc, count, eq, getTableColumns, isNull, lt, or } from "drizzle-orm";
import type { EvaluationTask } from "../contracts/evaluation.js";
import { PRIVATE_IMPORT_REF } from "../contracts/harbor-registry.js";
import type { Database } from "./client.js";
import { benchmarks, evaluations, runBatches } from "./schema.js";

/** A task frozen from the registry (freezeRegistryTasks): its digest, name, and bundle. */
export type FrozenTask = EvaluationTask;

/** A Harbor registry dataset an org added to run models on (schema's `benchmarks`). */
export interface Benchmark {
  id: number;
  orgId: number;
  /** The registry package, `org/name`. */
  name: string;
  ref: string;
  tasks: number;
  addedAt: string;
  /** Whether a worker is still downloading and checking its tasks, or why it couldn't. */
  status: "adding" | "ready" | "failed";
  error?: string;
}

export function createBenchmarkStore(db: Database) {
  // A dataset's task list can run to hundreds of entries; only the Dataset tab reads it.
  const { taskList: _, ...columns } = getTableColumns(benchmarks);
  const benchmark = (row: Omit<typeof benchmarks.$inferSelect, "taskList">): Benchmark => ({
    id: row.id,
    orgId: row.orgId,
    name: row.name,
    ref: row.ref,
    tasks: row.tasks,
    addedAt: row.addedAt.toISOString(),
    status: row.status,
    ...(row.error ? { error: row.error } : {}),
  });
  return {
    /** The org's benchmarks in the order they were added, with how many runs each has. */
    async list(orgId: number): Promise<(Benchmark & { runs: number })[]> {
      const rows = await db
        .select({ benchmark: columns, runs: count(evaluations.id) })
        .from(benchmarks)
        .leftJoin(
          evaluations,
          and(eq(evaluations.benchmarkId, benchmarks.id), isNull(evaluations.deletedAt)),
        )
        .where(eq(benchmarks.orgId, orgId))
        .groupBy(benchmarks.id)
        .orderBy(asc(benchmarks.addedAt), asc(benchmarks.id));
      return rows.map((row) => ({ ...benchmark(row.benchmark), runs: row.runs }));
    },
    async find(orgId: number, name: string): Promise<Benchmark | undefined> {
      const [row] = await db
        .select(columns)
        .from(benchmarks)
        .where(and(eq(benchmarks.orgId, orgId), eq(benchmarks.name, name)));
      return row ? benchmark(row) : undefined;
    },
    /** The tasks the benchmark had when added, as frozen then. */
    async tasks(id: number): Promise<FrozenTask[]> {
      const [row] = await db
        .select({ taskList: benchmarks.taskList })
        .from(benchmarks)
        .where(eq(benchmarks.id, id));
      return (row?.taskList as FrozenTask[] | undefined) ?? [];
    },
    /**
     * Starts adding the dataset: a new box, or a failed or stranded one tried again at `ref`. Returns the
     * org's benchmark of the same name, and whether a worker should now freeze its tasks.
     */
    async start(input: {
      orgId: number;
      name: string;
      ref: string;
      addedBy: number;
      /** A box still `adding` since before this instant has no worker, and may be restarted. */
      strandedBefore: Date;
    }): Promise<{ benchmark: Benchmark; started: boolean }> {
      const { strandedBefore: _, ...row_ } = input;
      const [row] = await db
        .insert(benchmarks)
        .values({ ...row_, tasks: 0, taskList: [], status: "adding" })
        .onConflictDoNothing()
        .returning(columns);
      if (row) return { benchmark: benchmark(row), started: true };
      const [retried] = await db
        .update(benchmarks)
        // Each attempt starts its own clock: a stranded box's staleness counts from this retry.
        .set({
          ref: input.ref,
          status: "adding",
          error: null,
          addedBy: input.addedBy,
          addedAt: new Date(),
        })
        .where(
          and(
            eq(benchmarks.orgId, input.orgId),
            eq(benchmarks.name, input.name),
            or(
              eq(benchmarks.status, "failed"),
              and(eq(benchmarks.status, "adding"), lt(benchmarks.addedAt, input.strandedBefore)),
            ),
          ),
        )
        .returning(columns);
      if (retried) return { benchmark: benchmark(retried), started: true };
      const existing = await this.find(input.orgId, input.name);
      if (!existing) throw new Error("Benchmark could not be saved");
      return { benchmark: existing, started: false };
    },
    /** Never replace or reuse a registry row, even a failed one with an outstanding worker. */
    async importPrivate(orgId: number, addedBy: number, name: string, taskList: FrozenTask[]) {
      const [row] = await db
        .insert(benchmarks)
        .values({
          orgId,
          addedBy,
          name,
          ref: PRIVATE_IMPORT_REF,
          status: "ready",
          tasks: taskList.length,
          taskList,
        })
        .onConflictDoNothing()
        .returning(columns);
      return row && benchmark(row);
    },
    /**
     * Swaps the entry of a ready private import's task with the same `taskId` for `task`, leaving
     * every other entry as it was. False when the benchmark or task is gone or no longer ready.
     */
    async replaceTask(id: number, task: FrozenTask): Promise<boolean> {
      return db.transaction(async (tx) => {
        const target = and(
          eq(benchmarks.id, id),
          eq(benchmarks.ref, PRIVATE_IMPORT_REF),
          eq(benchmarks.status, "ready"),
        );
        const [row] = await tx
          .select({ taskList: benchmarks.taskList })
          .from(benchmarks)
          .where(target)
          .for("update");
        const list = (row?.taskList as FrozenTask[] | undefined) ?? [];
        const index = list.findIndex((entry) => entry.taskId === task.taskId);
        if (index < 0) return false;
        await tx
          .update(benchmarks)
          .set({ taskList: list.map((entry, i) => (i === index ? task : entry)) })
          .where(target);
        return true;
      });
    },
    /** Its tasks, frozen by a worker; a box removed or settled meanwhile is left as it is. */
    async finish(id: number, taskList: FrozenTask[]): Promise<void> {
      await db
        .update(benchmarks)
        .set({ status: "ready", taskList, tasks: taskList.length, error: null })
        .where(and(eq(benchmarks.id, id), eq(benchmarks.status, "adding")));
    },
    /** Why its tasks couldn't be frozen, shown on its box. */
    async fail(id: number, error: string): Promise<void> {
      await db
        .update(benchmarks)
        .set({ status: "failed", error })
        .where(and(eq(benchmarks.id, id), eq(benchmarks.status, "adding")));
    },
    async remove(orgId: number, id: number, checked?: Set<string>): Promise<boolean> {
      return db.transaction(async (tx) => {
        const target = and(eq(benchmarks.id, id), eq(benchmarks.orgId, orgId));
        if (checked) {
          // Once locked, no batch can commit until removal finishes. Check for
          // inserts that committed after the route inspected unfinished runs.
          await tx.select({ id: benchmarks.id }).from(benchmarks).where(target).for("update");
          const batches = await tx
            .select({ id: runBatches.id })
            .from(runBatches)
            .where(eq(runBatches.benchmarkId, id));
          if (batches.some((batch) => !checked.has(batch.id))) return false;
        }
        const removed = await tx.delete(benchmarks).where(target).returning({ id: benchmarks.id });
        return removed.length > 0;
      });
    },
  };
}
export type BenchmarkStore = ReturnType<typeof createBenchmarkStore>;
