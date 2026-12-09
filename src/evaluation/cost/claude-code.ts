import { claudeCodeUsage } from "../../harnesses/claude-code/cost.js";
import { record } from "../trials/output.js";
import type { TokenUsage } from "../types.js";
import type { RequestUsage } from "./requests.js";
import { readTrajectory } from "./trajectory.js";

export interface ClaudeCodeCostMeasurement {
  modelVerified: boolean;
  tokenUsage: TokenUsage;
  requests: readonly RequestUsage[];
  largestPrompt: number;
  hourCacheWrite: number;
}

export function measureClaudeCodeCost(
  files: Map<string, string>,
  result: unknown,
  matches: (value: unknown) => boolean,
): ClaudeCodeCostMeasurement | undefined {
  const trajectory = readTrajectory(files);
  const measured = trajectory && claudeCodeUsage(trajectory, record(record(result).agent_result));
  if (!measured) return undefined;
  return {
    modelVerified: measured.models.every(matches),
    tokenUsage: measured.usage,
    requests: measured.requests,
    largestPrompt: measured.largestPrompt,
    hourCacheWrite: measured.hourCacheWrite,
  };
}
