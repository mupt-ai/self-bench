import { findModel, nativePricing } from "../../contracts/models.js";
import { claudeCodeUsage } from "../../harnesses/claude-code/cost.js";
import { record } from "../trials/output.js";
import type { TokenUsage } from "../types.js";
import { requestsCost } from "./requests.js";
import { readTrajectory } from "./trajectory.js";

export interface MuseCodeCostMeasurement {
  modelVerified: boolean;
  tokenUsage: TokenUsage;
  apiCostUsd?: number;
}

function pricingFor(name: unknown) {
  if (typeof name !== "string") return undefined;
  const model = findModel(name.replace(/^meta\//, ""));
  return model?.vendor === "meta" ? nativePricing(model) : undefined;
}

export function measureMuseCodeCost(
  files: Map<string, string>,
  result: unknown,
): MuseCodeCostMeasurement | undefined {
  const trajectory = readTrajectory(files);
  const measured = trajectory && claudeCodeUsage(trajectory, record(record(result).agent_result));
  if (!measured) return undefined;
  let apiCostUsd = 0;
  for (const request of measured.requests) {
    if (request.input + request.output + request.cacheRead + request.cacheWrite === 0) continue;
    const pricing = pricingFor(request.model);
    if (!pricing) return { modelVerified: false, tokenUsage: measured.usage };
    const cost = requestsCost(pricing, [request]);
    if (cost === undefined) return { modelVerified: true, tokenUsage: measured.usage };
    apiCostUsd += cost;
  }
  return { modelVerified: true, tokenUsage: measured.usage, apiCostUsd };
}
