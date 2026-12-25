import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { ArtifactStore } from "../artifacts/index.js";
import type { EvaluationScope } from "../contracts/evaluation-scope.js";
import type { Database } from "./client.js";
import { evaluationArtifactPrefix } from "./evaluation-rows.js";
import { trials } from "./evaluation-schema.js";
import { bumpRevision, lockEvaluation } from "./evaluation-tx.js";

/**
 * Deletes the logs, transcripts, artifacts and solver archive of a finished run's trials, and
 * clears the rows' pointers to them. The rows stay: releases and retries find a trial by its
 * position. Returns the positions of the trials that still held files; `apply: false` only
 * reports them.
 */
async function purgeTrials(
  db: Database,
  artifacts: ArtifactStore,
  ensureImported: (scope: EvaluationScope, id: string) => Promise<void>,
  scope: EvaluationScope,
  id: string,
  indices: readonly number[],
  apply: boolean,
): Promise<number[]> {
  if (indices.length === 0) return [];
  await ensureImported(scope, id);
  const prefix = evaluationArtifactPrefix(scope, id);
  // The run stays locked from the check to the update, so nothing claims, regrades or retries
  // these trials meanwhile. A failure rolls the rows back, and a rerun deletes the rest.
  return db.transaction(async (tx) => {
    const run = await lockEvaluation(tx, scope, id);
    if (!run || (run.status !== "completed" && run.status !== "failed")) return [];
    const holding = and(
      eq(trials.evaluationId, id),
      inArray(trials.trialIndex, [...indices]),
      inArray(trials.status, ["completed", "failed"]),
      or(
        isNotNull(trials.outputKey),
        sql`${trials.artifacts} <> '[]'::jsonb`,
        sql`${trials.metadata} ? 'solverArchiveKey'`,
      ),
    );
    const held = (await tx.select({ index: trials.trialIndex }).from(trials).where(holding)).map(
      (row) => row.index,
    );
    if (!apply) return held;
    // Every finished hidden trial is swept, not only those whose rows hold files: a grade that
    // was in flight during an earlier purge may have written some back.
    const finished = (
      await tx
        .select({ index: trials.trialIndex })
        .from(trials)
        .where(
          and(
            eq(trials.evaluationId, id),
            inArray(trials.trialIndex, [...indices]),
            inArray(trials.status, ["completed", "failed"]),
          ),
        )
    ).map((row) => row.index);
    for (const index of finished) {
      const listed = [
        ...(await artifacts.list(`${prefix}artifacts/${index}`)),
        ...(await artifacts.list(`${prefix}trials/${index}`)),
        // Imported solver files each have a name of their own (importTrialOutput).
        ...(await artifacts.list(`${prefix}solver`)).filter((entry) =>
          entry.key.startsWith(`${prefix}solver/${index}.`),
        ),
      ];
      // Every object kept per trial: its files, output, solver archive, failure notes, and task files.
      const single = [
        "solver/" + index + ".tar.gz",
        "failures/" + index + ".md",
        "tasks/" + index + ".json",
      ];
      const keys = [...listed.map((entry) => entry.key), ...single.map((name) => prefix + name)];
      for (const key of keys) await artifacts.delete(key);
    }
    if (held.length === 0) return held;
    await tx
      .update(trials)
      .set({
        outputKey: null,
        artifacts: [],
        metadata: sql`nullif(${trials.metadata} - 'solverArchiveKey' - 'importedOutput', '{}'::jsonb)`,
      })
      .where(and(eq(trials.evaluationId, id), inArray(trials.trialIndex, held)));
    await bumpRevision(tx, id);
    return held;
  });
}

export function createPurgeOperations(
  db: Database,
  artifacts: ArtifactStore,
  ensureImported: (scope: EvaluationScope, id: string) => Promise<void>,
) {
  return {
    purgeTrials: (scope: EvaluationScope, id: string, indices: readonly number[], apply: boolean) =>
      purgeTrials(db, artifacts, ensureImported, scope, id, indices, apply),
  };
}
