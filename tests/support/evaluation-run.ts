import type { ArtifactStore } from "../../src/artifacts/index.js";
import { scopeOf } from "../../src/contracts/evaluation-scope.js";
import { failTrial, finishEvaluation, startEvaluation } from "../../src/evaluation/lifecycle.js";
import { explainTrialFailure } from "../../src/evaluation/summaries/failure-summary.js";
import { gradeTrial } from "../../src/evaluation/trials/grade.js";
import { trialInput } from "../../src/evaluation/trials/input.js";
import { environmentSecrets, redactOutput } from "../../src/evaluation/trials/output.js";
import { executeTrial, type RunnerOptions } from "../../src/evaluation/trials/runner.js";
import type { EvaluationInput } from "../../src/evaluation/types.js";
import { runCommand } from "../../src/lib/process.js";
import { runEvaluationTrials } from "../../src/workflows/evaluation/guarded-run.js";
import { testGateway } from "./evaluation-gateway.js";

/**
 * The evaluation workflow's own orchestration over the record and runner directly, in place of
 * Temporal activities: one trial at a time, each given only its own task as a trial workflow is.
 * API keys' trials reach a test gateway unless `options` names one.
 */
export function runEvaluation(
  store: ArtifactStore,
  input: EvaluationInput,
  options: RunnerOptions,
): Promise<void> {
  return runEvaluationTrials(
    input,
    {
      startSolverEvaluation: (input) => startEvaluation(store, input),
      failSolverTrial: (input, index) => failTrial(store, input, index),
      finishSolverEvaluation: (input) => finishEvaluation(store, input),
    },
    async (input, index) => {
      const trial = trialInput(input, index);
      const outcome = await executeTrial(store, trial, index, {
        gateway: testGateway(),
        ...options,
      });
      if (outcome.needsGrading)
        await gradeTrial(store, trial, index, { gateway: testGateway(), ...options });
      // As the trial workflow does, once the trial has ended.
      if (input.explainFailures)
        await explainTrialFailure(
          store,
          { ...scopeOf(input), id: input.id, index },
          {
            command: options.command ?? runCommand,
            env: options.env,
            redact: (text) => redactOutput(text, environmentSecrets(options.env ?? {})),
          },
        );
    },
    1,
  );
}
