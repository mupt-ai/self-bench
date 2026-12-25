import { and, eq, isNull } from "drizzle-orm";
import type { TaskLimitEdits } from "../../contracts/task-limits.js";
import type { Database } from "../../db/client.js";
import { tasks, taskVariants } from "../../db/schema.js";
import { tombstone } from "./deletion.js";

/** The uploaded version of a task: the run that holds its bundle, and who uploaded it. */
export interface TaskReplacement {
  readonly runId: string;
  readonly bundleKey: string;
  readonly userId: number;
  /** The limits its task.toml says; the old version's when the file is from before it said them. */
  readonly limits?: TaskLimitEdits;
}

/**
 * Puts an uploaded version in an approved task's place: a row of its own, under a new run ID, so
 * its results never mix with the old version's. It keeps the task's name, source and tier, and the
 * approval, now the uploader's. The old row is deleted as a person's deletion is, which keeps its
 * bundle and trials. The new version runs on its own Dockerfiles: the old images hold the old
 * files. False when the task is no longer there or approved, or an environment is checking it: a
 * check reserves its variant under a share lock on the task, so none can start once this has it.
 */
export function replaceTaskRow(
  db: Database,
  id: number,
  version: TaskReplacement,
  at: Date,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [task] = await tx
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.id, id),
          isNull(tasks.deletedAt),
          eq(tasks.pipelineStatus, "accepted"),
          eq(tasks.reviewDecision, "approve"),
        ),
      )
      .for("update");
    if (!task) return false;
    const [checking] = await tx
      .select({ id: taskVariants.id })
      .from(taskVariants)
      .where(and(eq(taskVariants.parentId, id), eq(taskVariants.pipelineStatus, "in_progress")))
      .limit(1);
    if (checking) return false;
    await tombstone(tx, id, at);
    await tx.insert(tasks).values({
      repoId: task.repoId,
      runId: version.runId,
      candidateId: task.candidateId,
      taskId: task.taskId,
      sourcePr: task.sourcePr,
      sourceUrl: task.sourceUrl,
      baseCommit: task.baseCommit,
      title: task.title,
      sourcePrs: task.sourcePrs,
      difficulty: task.difficulty,
      pipelineStatus: "accepted",
      stage: "accepted",
      bundleKey: version.bundleKey,
      limits: version.limits ?? task.limits,
      reviewDecision: "approve",
      reviewNote: `Uploaded to replace ${task.runId}/${task.taskId}`,
      reviewedBy: version.userId,
      reviewedAt: at,
      syncedAt: at,
    });
    return true;
  });
}
