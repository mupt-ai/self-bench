import { and, eq, isNull } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { tasks, taskVariants } from "../../db/schema.js";

export class TaskNotFoundError extends Error {
  constructor() {
    super("task not found");
  }
}

/** A review of a task whose workflow has not settled it yet. */
export class TaskNotSettledError extends Error {
  constructor() {
    super("Task generation is still in progress");
  }
}

/** Keep status validation and tombstoning under the same row lock as ingestion/progress. */
export function tombstoneTask(
  db: Database,
  repoId: number,
  runId: string,
  taskId: string,
  now: () => Date,
): Promise<"deleted" | "active" | "missing"> {
  return db.transaction(async (tx) => {
    const [task] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.repoId, repoId), eq(tasks.runId, runId), eq(tasks.taskId, taskId)))
      .for("update");
    if (!task) return "missing";
    if (task.deletedAt) return "deleted";
    if (task.pipelineStatus === "in_progress") return "active";
    await tombstone(tx, task.id, now());
    return "deleted";
  });
}

/**
 * Marks a task row its transaction has locked as deleted. Its variants go with it: their trials
 * leave current results as the task's do, and a check still running settles nothing, since a
 * variant's writes skip deleted rows.
 */
export async function tombstone(tx: Pick<Database, "update">, id: number, at: Date) {
  await tx.update(tasks).set({ deletedAt: at }).where(eq(tasks.id, id));
  await tx
    .update(taskVariants)
    .set({ deletedAt: at })
    .where(and(eq(taskVariants.parentId, id), isNull(taskVariants.deletedAt)));
}
