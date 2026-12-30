import type { ArtifactStore } from "../../artifacts/index.js";
import { scopeOf } from "../../contracts/evaluation-scope.js";
import { trialPassed, trialScore } from "../../contracts/scoring.js";
import { requireEvaluations } from "../store.js";
import type { EvaluationTrial, FailedTrial, FailureSummary } from "../types.js";
import { type AskOptions, askModel, chosenModel, platformModel } from "./ask-model.js";
import { materialKey, storedFailureMaterial } from "./failure-material.js";
import { evaluationPrompt } from "./prompts.js";

/** The longest summary kept; the prompt asks for a few sentences. */
const SUMMARY_CHARS = 2_000;

/**
 * Whether a trial completed, failed its tests, and has no explanation yet. A trial a cyber
 * classifier blocked is not explained: its error already says why.
 */
export function explainable(trial: EvaluationTrial): boolean {
  return (
    trial.status === "completed" &&
    trialScore(trial) !== undefined &&
    !trialPassed(trial) &&
    !trial.failureSummary &&
    !trial.cyberBlocked
  );
}

/**
 * Explains a trial that was saved failing its tests and adds the explanation to the trial: from the
 * material it kept, or else, given its task's bundle, from what its evaluation stored. Any other
 * trial is left alone. It needs no sandbox, so it runs apart from the trial, on its own.
 */
export async function explainTrialFailure(
  store: ArtifactStore,
  request: FailedTrial,
  options: AskOptions,
): Promise<void> {
  const evaluations = requireEvaluations(store);
  const trial = await evaluations.getTrial(request, request.id, request.index);
  if (!trial || !explainable(trial)) return;
  const asked = request.explanation
    ? await chosenModel("Explanation", scopeOf(request), request.explanation, options)
    : platformModel(options);
  if (!asked) return;
  const kept = await store.getByKey(materialKey(request));
  let material = kept ? Buffer.from(kept).toString("utf8") : undefined;
  if (!kept && request.bundleKey) {
    const detailed = await evaluations.getTrial(request, request.id, request.index, {
      includeOutput: true,
    });
    if (!detailed || !explainable(detailed)) return;
    material = options.redact(
      await storedFailureMaterial(store, request, request.bundleKey, detailed),
    );
  }
  if (!material) return;
  let summary: FailureSummary;
  try {
    summary = await askModel(
      asked,
      material,
      {
        system: evaluationPrompt("explain-failure"),
        ask: "Explain why this attempt failed its tests.",
        limit: SUMMARY_CHARS,
      },
      options,
    );
  } catch (error) {
    options.signal?.throwIfAborted();
    console.warn(`No explanation: ${error instanceof Error ? error.message : error}`);
    return;
  }
  await evaluations.setFailureSummary(request, request.id, request.index, summary);
}
