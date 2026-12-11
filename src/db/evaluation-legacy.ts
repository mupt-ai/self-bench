import { and, eq, gte, isNull } from "drizzle-orm";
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
import { lockEvaluation, scopeMatch, upsertTrial } from "./evaluation-tx.js";

/** Reads the latest legacy create-only snapshot for an evaluation, when one exists in the bucket. */
async function readLegacySnapshot(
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

/** Imports a pre-Postgres snapshot if absent, and hydrates migrated legacy summary rows once. */
export async function ensureLegacyImported(
  db: Database,
  artifacts: ArtifactStore,
  scope: EvaluationScope,
  id: string,
): Promise<void> {
  const [existing] = await db
    .select({ id: evaluations.id, hydrated: evaluations.hydrated })
    .from(evaluations)
    .where(and(eq(evaluations.id, id), scopeMatch(scope)));
  if (existing) {
    if (!existing.hydrated) await hydrateLegacyRow(db, artifacts, scope, id);
    return;
  }
  const legacy = await readLegacySnapshot(artifacts, scope, id);
  if (legacy) await insertEvaluationIfAbsent(db, artifacts, scope, legacy);
}

/**
 * Hydrates a row migrated from legacy `*_summaries` against its latest bucket snapshot once.
 * Because summaries were best-effort and could lag the snapshot, a snapshot at revision >= the
 * migrated row replaces the full evaluation and trial state (status, rewards, costs, claims,
 * artifacts, and immutable output blobs); otherwise only missing outputs/artifacts are filled.
 */
async function hydrateLegacyRow(
  db: Database,
  artifacts: ArtifactStore,
  scope: EvaluationScope,
  id: string,
): Promise<void> {
  const legacy = await readLegacySnapshot(artifacts, scope, id);
  const outputKeys = legacy
    ? await Promise.all(
        legacy.trials.map((trial, index) => writeTrialOutput(artifacts, scope, id, index, trial)),
      )
    : [];
  await db.transaction(async (tx) => {
    const row = await lockEvaluation(tx, scope, id);
    if (!row || row.hydrated) return;
    if (legacy && legacy.revision >= row.revision) {
      const { id: _, ...evalFields } = toEvaluationInsert(legacy, true);
      await tx.update(evaluations).set(evalFields).where(eq(evaluations.id, id));
      for (let index = 0; index < legacy.trials.length; index += 1) {
        const trial = legacy.trials[index];
        if (!trial) continue;
        await upsertTrial(tx, toTrialInsert(id, index, trial, outputKeys[index] ?? null));
      }
      await tx
        .delete(trials)
        .where(and(eq(trials.evaluationId, id), gte(trials.trialIndex, legacy.trials.length)));
      return;
    }
    if (legacy) {
      for (let index = 0; index < legacy.trials.length; index += 1) {
        const trial = legacy.trials[index];
        const outputKey = outputKeys[index] ?? null;
        if (!trial || (trial.artifacts.length === 0 && !outputKey)) continue;
        await tx
          .update(trials)
          .set({
            ...(trial.artifacts.length > 0 ? { artifacts: trial.artifacts } : {}),
            ...(outputKey ? { outputKey } : {}),
          })
          .where(
            and(
              eq(trials.evaluationId, id),
              eq(trials.trialIndex, index),
              isNull(trials.outputKey),
            ),
          );
      }
    }
    await tx.update(evaluations).set({ hydrated: true }).where(eq(evaluations.id, id));
  });
}

/** Hydrates any unhydrated migrated rows in `scope`; returns true if any rows were hydrated. */
export async function hydrateUnhydratedInScope(
  db: Database,
  artifacts: ArtifactStore,
  scope: EvaluationScope,
): Promise<boolean> {
  const pending = await db
    .select({ id: evaluations.id })
    .from(evaluations)
    .where(and(scopeMatch(scope), eq(evaluations.hydrated, false)));
  if (pending.length === 0) return false;
  for (const row of pending) await hydrateLegacyRow(db, artifacts, scope, row.id);
  return true;
}
