import type { EvaluationRun, EvaluationTrial } from "../../types.js";
import { DARI_BILLING, responseCost } from "./billing.js";

export function isDariRun(run: Pick<EvaluationRun, "credentials" | "modelName">): boolean {
  return (
    run.credentials?.provider === "dari" ||
    (run.credentials?.provider === "custom" && run.modelName === "openai/dari/routing")
  );
}

/** Use only prices returned by Dari; a trial with no valid bill has no cost. */
export function dariTrialCost(
  run: EvaluationRun,
  trial: EvaluationTrial,
  files: Map<string, string>,
): Pick<EvaluationTrial, "apiCostUsd" | "costSource" | "modelVerified"> {
  if (!isDariRun(run) || trial.harness !== "pi") return {};
  const bill = files.get(DARI_BILLING);
  if (bill === undefined) return {};
  const cost = responseCost(bill);
  return cost === undefined
    ? {}
    : { modelVerified: true, apiCostUsd: cost, costSource: "router-reference-rates" };
}
