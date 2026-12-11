import { and, eq, isNull } from "drizzle-orm";
import type { ArtifactStore } from "../artifacts/index.js";
import type { EvaluationRun } from "../contracts/evaluation.js";
import { type EvaluationScope, withBatchId } from "../contracts/evaluation-scope.js";
import type { Database } from "./client.js";
import {
  evaluationArtifactPrefix,
  toEvaluationInsert,
  toTrialInsert,
  writeTrialOutput,
} from "./evaluation-rows.js";
import { evaluations, trials } from "./evaluation-schema.js";
import { lockEvaluation, scopeMatch } from "./evaluation-tx.js";

/** Reads the latest legacy create-only snapshot for an evaluation, when one exists in the bucket. */
export async function readLegacySnapshot(
  artifacts: ArtifactStore,
  scope: EvaluationScope,
  id: string,
): Promise<EvaluationRun | undefined> {
  const entries = (await artifacts.list(`${evaluationArtifactPrefix(scope, id)}snapshots`)).filter(
    (entry) => /\/snapshots\/\d{10}\.json$/.test(entry.key),
  );
  const latest = entries.sort((left, right) => right.key.localeCompare(left.key))[0];
  const bytes = latest ? await artifacts.getByKey(latest.key) : undefined;
  return bytes
    ? withBatchId(JSON.parse(Buffer.from(bytes).toString("utf8")) as EvaluationRun)
    : undefined;
}

/** Inserts an evaluation and its trials once (idempotent no-op if the ID already exists). */
export async function insertEvaluationIfAbsent(
  db: Database,
  artifacts: ArtifactStore,
  scope: EvaluationScope,
  run: EvaluationRun,
): Promise<boolean> {
  const outputKeys = await Promise.all(
    run.trials.map((trial, index) => writeTrialOutput(artifacts, scope, run.id, index, trial)),
  );
  const evalInsert = toEvaluationInsert(run, true);
  const trialInserts = run.trials.map((trial, index) =>
    toTrialInsert(run.id, index, trial, outputKeys[index] ?? null),
  );
  return db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(evaluations)
      .values(evalInsert)
      .onConflictDoNothing()
      .returning({ id: evaluations.id });
    if (!inserted) return false;
    if (trialInserts.length > 0) await tx.insert(trials).values(trialInserts).onConflictDoNothing();
    return true;
  });
}

/** Imports a pre-Postgres snapshot if absent, and optionally hydrates legacy summary rows once. */
export async function ensureLegacyImported(
  db: Database,
  artifacts: ArtifactStore,
  scope: EvaluationScope,
  id: string,
  hydrate = false,
): Promise<void> {
  const [existing] = await db
    .select({ id: evaluations.id, hydrated: evaluations.hydrated })
    .from(evaluations)
    .where(and(eq(evaluations.id, id), scopeMatch(scope)));
  if (existing) {
    if (hydrate && !existing.hydrated) await hydrateLegacyRow(db, artifacts, scope, id);
    return;
  }
  const legacy = await readLegacySnapshot(artifacts, scope, id);
  if (legacy) await insertEvaluationIfAbsent(db, artifacts, scope, legacy);
}

/** Hydrates artifacts and `{ log, steps }` once for a row migrated from legacy `*_summaries`. */
export async function hydrateLegacyRow(
  db: Database,
  artifacts: ArtifactStore,
  scope: EvaluationScope,
  id: string,
): Promise<void> {
  const legacy = await readLegacySnapshot(artifacts, scope, id);
  const updates = legacy
    ? await Promise.all(
        legacy.trials.map(async (trial, index) => ({
          index,
          artifacts: trial.artifacts,
          outputKey: await writeTrialOutput(artifacts, scope, id, index, trial),
        })),
      )
    : [];
  await db.transaction(async (tx) => {
    const row = await lockEvaluation(tx, scope, id);
    if (!row || row.hydrated) return;
    for (const update of updates) {
      if (update.artifacts.length === 0 && !update.outputKey) continue;
      await tx
        .update(trials)
        .set({
          ...(update.artifacts.length > 0 ? { artifacts: update.artifacts } : {}),
          ...(update.outputKey ? { outputKey: update.outputKey } : {}),
        })
        .where(
          and(
            eq(trials.evaluationId, id),
            eq(trials.trialIndex, update.index),
            isNull(trials.outputKey),
          ),
        );
    }
    await tx.update(evaluations).set({ hydrated: true }).where(eq(evaluations.id, id));
  });
}
