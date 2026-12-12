import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import type { EvaluationScope } from "../contracts/evaluation-scope.js";
import type { Database } from "./client.js";
import type { TrialInsert } from "./evaluation-rows.js";
import { evaluations, trialAttempts, trials } from "./evaluation-schema.js";
import { scopeTables } from "./scope-tables.js";

export type EvaluationTx = Parameters<Parameters<Database["transaction"]>[0]>[0];

export function scopeMatch(scope: EvaluationScope) {
  const { evaluation, id } = scopeTables(scope);
  return eq(evaluation, id);
}

export async function lockEvaluation(tx: EvaluationTx, scope: EvaluationScope, id: string) {
  const [row] = await tx
    .select()
    .from(evaluations)
    .where(and(eq(evaluations.id, id), scopeMatch(scope)))
    .for("update");
  return row;
}

export async function updateHeldTrial(
  tx: EvaluationTx,
  id: string,
  index: number,
  claimId: string,
  set: PgUpdateSetSource<typeof trials>,
): Promise<boolean> {
  const [updated] = await tx
    .update(trials)
    .set(set)
    .where(
      and(
        eq(trials.evaluationId, id),
        eq(trials.trialIndex, index),
        eq(trials.status, "running"),
        eq(trials.claim, claimId),
      ),
    )
    .returning({ trialIndex: trials.trialIndex });
  return Boolean(updated);
}

/** Checkpoints can carry stale trial metadata; only the activity writer owns this key. */
export function heldTrialFields(row: TrialInsert) {
  const { evaluationId: _, trialIndex: __, metadata, ...fields } = row;
  const next = sql`${JSON.stringify(metadata ?? null)}::jsonb`;
  const preserved = sql`case when ${trials.metadata} ? 'activity' then
    coalesce(nullif(${next}, 'null'::jsonb), '{}'::jsonb)
      || jsonb_build_object('activity', ${trials.metadata}->'activity')
    else nullif(${next}, 'null'::jsonb) - 'activity' end`;
  return { ...fields, metadata: preserved };
}

export const loadTrials = (tx: Pick<Database, "select">, evaluationId: string) =>
  tx
    .select()
    .from(trials)
    .where(eq(trials.evaluationId, evaluationId))
    .orderBy(asc(trials.trialIndex));

export const bumpRevision = (tx: EvaluationTx, evaluationId: string) =>
  tx
    .update(evaluations)
    .set({ revision: sql`${evaluations.revision} + 1` })
    .where(eq(evaluations.id, evaluationId));

export async function upsertTrial(tx: EvaluationTx, row: TrialInsert): Promise<void> {
  const { evaluationId: _, trialIndex: __, ...fields } = row;
  await tx
    .insert(trials)
    .values(row)
    .onConflictDoUpdate({ target: [trials.evaluationId, trials.trialIndex], set: fields });
}

export async function failOpenAttempts(
  tx: EvaluationTx,
  evaluationId: string,
  error: string,
  finishedAt: Date,
  trialIndex?: number,
): Promise<void> {
  await tx
    .update(trialAttempts)
    .set({ status: "failed", error, finishedAt })
    .where(
      and(
        eq(trialAttempts.evaluationId, evaluationId),
        ...(trialIndex === undefined ? [] : [eq(trialAttempts.trialIndex, trialIndex)]),
        inArray(trialAttempts.status, ["claimed", "solving"]),
      ),
    );
}

/** Fails all queued/running trials of an evaluation and marks their active attempts failed. */
export async function failUnfinishedTrials(
  tx: EvaluationTx,
  evaluationId: string,
  error: string,
  now: Date,
  setFinishedAt: boolean,
): Promise<void> {
  await tx
    .update(trials)
    .set({ status: "failed", error, ...(setFinishedAt ? { finishedAt: now } : {}) })
    .where(
      and(eq(trials.evaluationId, evaluationId), inArray(trials.status, ["queued", "running"])),
    );
  await failOpenAttempts(tx, evaluationId, error, now);
}
