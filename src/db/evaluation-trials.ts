import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { ArtifactStore } from "../artifacts/index.js";
import type { EvaluationRun, EvaluationTrial, FailureSummary } from "../contracts/evaluation.js";
import type { EvaluationBlocked } from "../contracts/evaluation-guard.js";
import type { EvaluationScope } from "../contracts/evaluation-scope.js";
import type { TrialActivity } from "../contracts/trial-activity.js";
import type { Database } from "./client.js";
import { createJudgeGrantOperations } from "./evaluation-judge-grants.js";
import { createPurgeOperations } from "./evaluation-purge.js";
import {
  evaluationFromRows,
  RepeatSpendError,
  toTrialInsert,
  trialFromRow,
  writeTrialOutput,
} from "./evaluation-rows.js";
import { evaluations, trialAttempts, trials } from "./evaluation-schema.js";
import {
  bumpRevision,
  failOpenAttempts,
  heldTrialFields,
  loadTrials,
  lockEvaluation,
  updateHeldTrial,
} from "./evaluation-tx.js";

/**
 * Conditional SQL row transitions for trials and `trial_attempts`. Every write locks `evaluations`
 * first, then `trials`, then `trial_attempts`, preventing deadlocks and guaranteeing linearizable
 * cancellation and no-repeat-spend semantics without object-storage CAS loops.
 */
export function createTrialOperations(
  db: Database,
  artifacts: ArtifactStore,
  ensureImported: (scope: EvaluationScope, id: string) => Promise<void>,
) {
  return {
    ...createPurgeOperations(db, artifacts, ensureImported),
    ...createJudgeGrantOperations(db),
    async claimTrial(
      scope: EvaluationScope,
      id: string,
      index: number,
      claimId: string,
    ): Promise<{ run: EvaluationRun; trial: EvaluationTrial }> {
      await ensureImported(scope, id);
      return db.transaction(async (tx) => {
        const evalRow = await lockEvaluation(tx, scope, id);
        if (evalRow?.status !== "running") throw new RepeatSpendError();
        const [trialRow] = await tx
          .select()
          .from(trials)
          .where(and(eq(trials.evaluationId, id), eq(trials.trialIndex, index)))
          .for("update");
        const abandoned =
          trialRow?.status === "running" &&
          trialRow.claim !== null &&
          trialRow.solverStartedAt === null;
        if (!trialRow || (trialRow.status !== "queued" && !abandoned)) throw new RepeatSpendError();
        const now = new Date();
        if (trialRow.claim) {
          await tx
            .update(trialAttempts)
            .set({ status: "superseded", finishedAt: now })
            .where(eq(trialAttempts.id, trialRow.claim));
        }
        const [countRow] = await tx
          .select({ max: sql<number>`coalesce(max(${trialAttempts.attemptNumber}), 0)` })
          .from(trialAttempts)
          .where(and(eq(trialAttempts.evaluationId, id), eq(trialAttempts.trialIndex, index)));
        await tx
          .update(trials)
          .set({ status: "running", claim: claimId, startedAt: now })
          .where(and(eq(trials.evaluationId, id), eq(trials.trialIndex, index)));
        await tx.insert(trialAttempts).values({
          id: claimId,
          evaluationId: id,
          trialIndex: index,
          attemptNumber: Number(countRow?.max ?? 0) + 1,
          status: "claimed",
          claimedAt: now,
        });
        const [bumped] = await bumpRevision(tx, id).returning();
        const allTrials = await loadTrials(tx, id);
        const claimed = allTrials.find((row) => row.trialIndex === index);
        if (!claimed) throw new RepeatSpendError();
        return {
          run: evaluationFromRows(bumped ?? evalRow, allTrials),
          trial: trialFromRow(claimed),
        };
      });
    },

    async startSolver(
      scope: EvaluationScope,
      id: string,
      index: number,
      claimId: string,
      startedAt: string,
    ): Promise<void> {
      const when = new Date(startedAt);
      await db.transaction(async (tx) => {
        const evalRow = await lockEvaluation(tx, scope, id);
        if (evalRow?.status !== "running") throw new RepeatSpendError();
        if (
          !(await updateHeldTrial(tx, id, index, claimId, {
            solverStartedAt: when,
            metadata: sql`coalesce(${trials.metadata}, '{}'::jsonb) || '{"activity":{"phase":"preparing","actions":[]}}'::jsonb`,
          }))
        )
          throw new RepeatSpendError();
        await tx
          .update(trialAttempts)
          .set({ status: "solving", solverStartedAt: when })
          .where(eq(trialAttempts.id, claimId));
        await bumpRevision(tx, id);
      });
    },

    async saveTrialActivity(
      scope: EvaluationScope,
      id: string,
      index: number,
      claimId: string,
      activity: TrialActivity,
    ): Promise<void> {
      await db.transaction(async (tx) => {
        const evalRow = await lockEvaluation(tx, scope, id);
        if (evalRow?.status !== "running") return;
        await updateHeldTrial(tx, id, index, claimId, {
          metadata: sql`coalesce(${trials.metadata}, '{}'::jsonb) || ${JSON.stringify({ activity })}::jsonb`,
        });
      });
    },

    async saveTrial(
      scope: EvaluationScope,
      id: string,
      index: number,
      claimId: string,
      trial: EvaluationTrial,
    ): Promise<boolean> {
      const outputKey = await writeTrialOutput(artifacts, scope, id, index, trial);
      const fields = heldTrialFields(toTrialInsert(id, index, trial, outputKey));
      return db.transaction(async (tx) => {
        const evalRow = await lockEvaluation(tx, scope, id);
        if (evalRow?.status !== "running") return false;
        if (!(await updateHeldTrial(tx, id, index, claimId, fields))) return false;
        if (trial.status === "completed" || trial.status === "failed") {
          await tx
            .update(trialAttempts)
            .set({
              status: trial.status,
              error: trial.error ?? null,
              finishedAt: trial.finishedAt ? new Date(trial.finishedAt) : new Date(),
            })
            .where(eq(trialAttempts.id, claimId));
        }
        await bumpRevision(tx, id);
        return true;
      });
    },

    async requeueTrial(scope: EvaluationScope, id: string, index: number, claimId: string) {
      const now = new Date();
      return db.transaction(async (tx) => {
        const evalRow = await lockEvaluation(tx, scope, id);
        if (evalRow?.status !== "running") return false;
        if (
          !(await updateHeldTrial(tx, id, index, claimId, {
            status: "queued",
            startedAt: null,
            claim: null,
            solverStartedAt: null,
          }))
        )
          return false;
        await tx
          .update(trialAttempts)
          .set({ status: "requeued", finishedAt: now })
          .where(eq(trialAttempts.id, claimId));
        await bumpRevision(tx, id);
        return true;
      });
    },

    async failTrial(
      scope: EvaluationScope,
      id: string,
      index: number,
      error: string,
    ): Promise<void> {
      await ensureImported(scope, id);
      const now = new Date();
      await db.transaction(async (tx) => {
        if (!(await lockEvaluation(tx, scope, id))) return;
        const [updated] = await tx
          .update(trials)
          .set({ status: "failed", error, finishedAt: now })
          .where(
            and(
              eq(trials.evaluationId, id),
              eq(trials.trialIndex, index),
              inArray(trials.status, ["queued", "running"]),
            ),
          )
          .returning({ trialIndex: trials.trialIndex });
        if (!updated) return;
        await failOpenAttempts(tx, id, error, now, index);
        await bumpRevision(tx, id);
      });
    },

    async setFailureSummary(
      scope: EvaluationScope,
      id: string,
      index: number,
      summary: FailureSummary,
    ): Promise<boolean> {
      await ensureImported(scope, id);
      return db.transaction(async (tx) => {
        if (!(await lockEvaluation(tx, scope, id))) return false;
        const [updated] = await tx
          .update(trials)
          .set({ failureSummary: summary })
          .where(
            and(
              eq(trials.evaluationId, id),
              eq(trials.trialIndex, index),
              eq(trials.status, "completed"),
              isNull(trials.failureSummary),
              sql`(${trials.rewards}->>'reward')::double precision = 0`,
              or(
                isNull(trials.metadata),
                sql`coalesce((${trials.metadata}->>'cyberBlocked')::boolean, false) = false`,
              ),
            ),
          )
          .returning({ trialIndex: trials.trialIndex });
        if (!updated) return false;
        await bumpRevision(tx, id);
        return true;
      });
    },

    async setBlocked(scope: EvaluationScope, id: string, blocked: EvaluationBlocked | null) {
      await ensureImported(scope, id);
      await db.transaction(async (tx) => {
        const evalRow = await lockEvaluation(tx, scope, id);
        if (evalRow?.status !== "running") return;
        const config = { ...(evalRow.config ?? {}) };
        if (blocked) config.blocked = blocked;
        else delete config.blocked;
        await tx
          .update(evaluations)
          .set({ config, revision: sql`${evaluations.revision} + 1` })
          .where(eq(evaluations.id, id));
      });
    },

    async requeueUnsolvedTrial(
      scope: EvaluationScope,
      id: string,
      index: number,
    ): Promise<boolean> {
      await ensureImported(scope, id);
      return db.transaction(async (tx) => {
        if ((await lockEvaluation(tx, scope, id))?.status !== "running") return false;
        const where = and(
          eq(trials.evaluationId, id),
          eq(trials.trialIndex, index),
          eq(trials.status, "failed"),
          isNull(trials.solverStartedAt),
        );
        const [updated] = await tx
          .update(trials)
          .set({ status: "queued", claim: null, error: null, startedAt: null, finishedAt: null })
          .where(where)
          .returning({ trialIndex: trials.trialIndex });
        if (!updated) return false;
        await bumpRevision(tx, id);
        return true;
      });
    },

    async listAttempts(evaluationId: string, trialIndex: number) {
      return db
        .select()
        .from(trialAttempts)
        .where(
          and(
            eq(trialAttempts.evaluationId, evaluationId),
            eq(trialAttempts.trialIndex, trialIndex),
          ),
        )
        .orderBy(asc(trialAttempts.attemptNumber));
    },
  };
}
