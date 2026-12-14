import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { ArtifactStore } from "../artifacts/index.js";
import type { EvaluationScope } from "../contracts/evaluation-scope.js";
import type { Database } from "./client.js";
import { evaluationArtifactPrefix } from "./evaluation-rows.js";
import { evaluations, trials } from "./evaluation-schema.js";
import { bumpRevision, lockEvaluation, scopeMatch } from "./evaluation-tx.js";

/**
 * Deletes the logs, transcripts, artifacts and solver archive of a finished run's trials, and
 * clears the rows' pointers to them. The rows stay: releases and retries find a trial by its
 * position. Returns the positions of the trials that still held files; `apply: false` only
 * reports them. Files go first, so a failure partway leaves rows that still list the rest.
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
  const [run] = await db
    .select({ status: evaluations.status })
    .from(evaluations)
    .where(and(eq(evaluations.id, id), scopeMatch(scope)));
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
  const held = (await db.select({ index: trials.trialIndex }).from(trials).where(holding)).map(
    (row) => row.index,
  );
  if (!apply || held.length === 0) return held;
  const prefix = evaluationArtifactPrefix(scope, id);
  for (const index of held) {
    const listed = [
      ...(await artifacts.list(`${prefix}artifacts/${index}`)),
      ...(await artifacts.list(`${prefix}trials/${index}`)),
    ];
    const keys = [...listed.map((entry) => entry.key), `${prefix}solver/${index}.tar.gz`];
    for (const key of keys) await artifacts.delete(key);
  }
  await db.transaction(async (tx) => {
    if (!(await lockEvaluation(tx, scope, id))) return;
    await tx
      .update(trials)
      .set({
        outputKey: null,
        artifacts: [],
        metadata: sql`nullif(${trials.metadata} - 'solverArchiveKey', '{}'::jsonb)`,
      })
      .where(and(eq(trials.evaluationId, id), inArray(trials.trialIndex, held)));
    await bumpRevision(tx, id);
  });
  return held;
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
