import { MAX_PENDING_TRIAL_WORKFLOWS } from "../../contracts/config/execution-limits.js";
import { trialInput } from "../../evaluation/trials/input.js";
import type { EvaluationInput } from "../../evaluation/types.js";
import { rethrowCancellation } from "../shared/cancellation.js";
import { runWithConcurrency } from "../shared/concurrency.js";
import { whenSandboxFree } from "../shared/sandbox-capacity.js";
import { gradingActivities } from "./proxies.js";

/**
 * Re-grades selected trials from their persisted solver artifacts without re-running the solver.
 *
 * @public
 */
export async function selfBenchRegradeWorkflow(
  input: EvaluationInput,
  indices: number[],
): Promise<void> {
  const limit = Math.min(MAX_PENDING_TRIAL_WORKFLOWS, input.maxTrials ?? Number.POSITIVE_INFINITY);
  if (limit <= 0) return;
  await runWithConcurrency(indices, limit, async (index) => {
    const single = trialInput(input, index);
    try {
      await whenSandboxFree(() => gradingActivities(single).gradeSolverTrial(single, index));
    } catch (error) {
      rethrowCancellation(error);
    }
  });
}
