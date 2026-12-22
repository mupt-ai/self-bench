import { WorkflowExecutionAlreadyStartedError } from "@temporalio/common";
import { ParentClosePolicy, startChild, workflowInfo } from "@temporalio/workflow";
import type { TrialGuardOutcome } from "../../contracts/evaluation-guard.js";
import { scopeOf } from "../../contracts/evaluation-scope.js";
import type { EvaluationInput } from "../../evaluation/types.js";
import { whenSandboxFree } from "../shared/sandbox-capacity.js";
import { selfBenchFailedTrialWorkflow } from "./explain-failed-trial.js";
import { runTrial } from "./guarded-run.js";
import { evaluationRecords, gradingActivities, trialActivities } from "./proxies.js";

/** Runs one trial of an evaluation and returns its compact guard outcome. */
export async function selfBenchSolverTrialWorkflow(
  input: EvaluationInput,
  index: number,
): Promise<TrialGuardOutcome> {
  const outcome = await runTrial(
    input,
    index,
    {
      runSolverTrial: (t, i) => whenSandboxFree(() => trialActivities(t).runSolverTrial(t, i)),
      gradeSolverTrial: (t, i) =>
        whenSandboxFree(() => gradingActivities(t).gradeSolverTrial(t, i)),
    },
    evaluationRecords,
  );
  if (input.explainFailures) {
    const bundleKey = input.tasks[0]?.bundleKey;
    try {
      await startChild(selfBenchFailedTrialWorkflow, {
        workflowId: `${workflowInfo().workflowId}/explain`,
        args: [{ ...scopeOf(input), id: input.id, index, ...(bundleKey ? { bundleKey } : {}) }],
        parentClosePolicy: ParentClosePolicy.ABANDON,
      });
    } catch (error) {
      // Someone asked for this trial's explanation already (Explain Failure in the app).
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
    }
  }
  return outcome;
}
