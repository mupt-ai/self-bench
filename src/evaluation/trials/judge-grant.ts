import { randomUUID } from "node:crypto";
import type { ArtifactStore } from "../../artifacts/index.js";
import { trialTimeouts } from "../../contracts/agent-limit.js";
import type { EvaluationScope } from "../../contracts/evaluation-scope.js";
import type { TrialJudge } from "../../gateway/trial-key.js";
import type { JudgeWindow } from "../../harnesses/native/verifier.js";
import { requireEvaluations } from "../store.js";
import type { EvaluationRun } from "../types.js";

/**
 * What a trial's judge key and verifier need. A private subscription judge's key names one
 * grading attempt (a fresh `grant`), and the gateway serves it only while the returned window is
 * open: just around the verifier's test run, in a first grading or a re-grade alike. The window
 * opens under the attempt's `claim` (a live trial) or none (a finished trial being re-graded),
 * stays open for at most a trial's time limit, and closes itself. Any other judge has no window.
 */
export function judgeAccess(
  execution: { judge?: TrialJudge | undefined; judgeOwner?: number | undefined },
  store: ArtifactStore,
  input: EvaluationScope & { id: string },
  run: Pick<EvaluationRun, "agentMinutes" | "taskMinutes">,
  index: number,
  claim?: string,
): { judge?: TrialJudge; window?: JudgeWindow } {
  const { judge, judgeOwner } = execution;
  if (!judge || judgeOwner === undefined) return judge ? { judge } : {};
  const grant = randomUUID();
  const { id } = input;
  const ttlMs = trialTimeouts(run.agentMinutes, run.taskMinutes).harborMs;
  return {
    judge: { ...judge, subscription: { userId: judgeOwner, index, grant } },
    window: {
      async open() {
        const until = new Date(Date.now() + ttlMs);
        if (
          !(await requireEvaluations(store).openJudgeGrant(input, id, index, claim, grant, until))
        )
          throw new Error("The private judge subscription cannot be used for this grading attempt");
      },
      // A failed close leaves the grant to lapse at `until`; it must not hide the verifier's result.
      close: () =>
        requireEvaluations(store)
          .closeJudgeGrant(id, index, grant)
          .catch(() => undefined),
    },
  };
}
