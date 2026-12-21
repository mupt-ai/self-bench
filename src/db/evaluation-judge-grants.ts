import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { EvaluationScope } from "../contracts/evaluation-scope.js";
import type { Database } from "./client.js";
import { evaluations, trials } from "./evaluation-schema.js";
import { lockEvaluation } from "./evaluation-tx.js";

/**
 * The window in which a private subscription judge may be called for one trial. The verifier
 * (or a re-grade) opens it under a fresh UUID just before it runs and closes it right after; the
 * gateway serves a judge call only while the key's UUID is the open one and `until` is ahead, so
 * a crashed worker's grant lapses on its own and a leaked key is dead the moment grading ends.
 */
export function createJudgeGrantOperations(db: Database) {
  return {
    /**
     * Opens `grant` on the trial: a live trial the attempt `claim` holds (its evaluation running),
     * or, with no claim, a finished or failed trial being re-graded. False when another attempt
     * holds the trial or its evaluation is gone, so a stale attempt can never open one.
     */
    async openJudgeGrant(
      scope: EvaluationScope,
      id: string,
      index: number,
      claim: string | undefined,
      grant: string,
      until: Date,
    ): Promise<boolean> {
      return db.transaction(async (tx) => {
        const run = await lockEvaluation(tx, scope, id);
        if (!run || run.deletedAt || (claim !== undefined && run.status !== "running"))
          return false;
        const [opened] = await tx
          .update(trials)
          .set({ judgeGrant: grant, judgeGrantUntil: until })
          .where(
            and(
              eq(trials.evaluationId, id),
              eq(trials.trialIndex, index),
              claim === undefined
                ? inArray(trials.status, ["completed", "failed"])
                : and(eq(trials.claim, claim), eq(trials.status, "running")),
            ),
          )
          .returning({ index: trials.trialIndex });
        return Boolean(opened);
      });
    },

    /** Closes `grant`, and only that one: a newer attempt's stays open. */
    async closeJudgeGrant(id: string, index: number, grant: string): Promise<void> {
      await db
        .update(trials)
        .set({ judgeGrant: null, judgeGrantUntil: null })
        .where(
          and(
            eq(trials.evaluationId, id),
            eq(trials.trialIndex, index),
            eq(trials.judgeGrant, grant),
          ),
        );
    },
  };
}

/** Whether `grant` is the trial's open one, for a run that is not deleted. */
export async function judgeGrantOpen(
  db: Database,
  runId: string,
  index: number,
  grant: string,
): Promise<boolean> {
  const [row] = await db
    .select({ index: trials.trialIndex })
    .from(trials)
    .innerJoin(evaluations, eq(evaluations.id, trials.evaluationId))
    .where(
      and(
        eq(trials.evaluationId, runId),
        eq(trials.trialIndex, index),
        eq(trials.judgeGrant, grant),
        sql`${trials.judgeGrantUntil} > now()`,
        isNull(evaluations.deletedAt),
      ),
    );
  return Boolean(row);
}
