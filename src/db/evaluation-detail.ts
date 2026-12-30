import { and, eq } from "drizzle-orm";
import type { ArtifactStore } from "../artifacts/index.js";
import type { EvaluationScope } from "../contracts/evaluation-scope.js";
import type { Database } from "./client.js";
import {
  evaluationFromRows,
  readTrialOutput,
  readTrialOutputs,
  trialFromRow,
} from "./evaluation-rows.js";
import { evaluations, trials } from "./evaluation-schema.js";
import { loadTrials, scopeMatch } from "./evaluation-tx.js";

export function createEvaluationDetail(
  db: Database,
  artifacts: ArtifactStore,
  ensureImported: (scope: EvaluationScope, id: string) => Promise<void>,
) {
  return {
    async get(scope: EvaluationScope, id: string, { includeOutput = true } = {}) {
      await ensureImported(scope, id);
      const [evalRow] = await db
        .select()
        .from(evaluations)
        .where(and(eq(evaluations.id, id), scopeMatch(scope)));
      if (!evalRow) return undefined;
      const trialRows = await loadTrials(db, id);
      const outputs = includeOutput ? await readTrialOutputs(artifacts, trialRows) : undefined;
      return evaluationFromRows(evalRow, trialRows, outputs);
    },

    /** Reads just one trial and optionally its saved log and transcript. */
    async getTrial(
      scope: EvaluationScope,
      id: string,
      index: number,
      { includeOutput = false } = {},
    ) {
      await ensureImported(scope, id);
      const [found] = await db
        .select({ trial: trials })
        .from(trials)
        .innerJoin(evaluations, eq(trials.evaluationId, evaluations.id))
        .where(and(eq(evaluations.id, id), scopeMatch(scope), eq(trials.trialIndex, index)));
      if (!found) return undefined;
      const output = includeOutput
        ? await readTrialOutput(artifacts, found.trial.outputKey)
        : undefined;
      return trialFromRow(found.trial, output);
    },
  };
}
