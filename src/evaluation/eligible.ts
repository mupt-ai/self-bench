import { isValidReward, trialScore } from "../contracts/scoring.js";
import type { EvaluationTrial } from "./types.js";

/**
 * A trial whose result can be compared: completed, the model's identity verified, a valid score in
 * [0, 1] (deterministic binary 0/1 or scalar/rubric), and a cost present. The Results chart and
 * public releases count only these. A trial a provider's cyber classifier blocked is compared as
 * its 0 (cyberBlocked), though it may have made no call to verify or price; a model that was
 * verified to be another one still is not.
 */
export function eligibleTrial(trial: EvaluationTrial): boolean {
  const score = trialScore(trial);
  const cost = trial.apiCostUsd;
  if (trial.cyberBlocked)
    return trial.status === "completed" && score === 0 && trial.modelVerified !== false;
  return (
    trial.status === "completed" &&
    trial.modelVerified === true &&
    isValidReward(score) &&
    typeof cost === "number" &&
    Number.isFinite(cost) &&
    cost >= 0
  );
}
