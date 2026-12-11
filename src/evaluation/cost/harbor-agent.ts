import { isCount, record } from "../trials/output.js";
import type { TokenUsage } from "../types.js";
import { type RequestUsage, sameUsage, sumUsage } from "./requests.js";
import {
  type HarborCallUsage,
  harborCallsCost,
  parseAtifStep,
  readAgentSteps,
} from "./trajectory.js";

export interface HarborAgentCostMeasurement {
  modelVerified: boolean;
  tokenUsage?: TokenUsage;
  requests?: readonly RequestUsage[];
  reportedCost?: number;
  /** False when cache writes are not recorded separately from ordinary input. */
  referenceRatesComplete?: boolean;
}

/** Measures Harbor's Mini-SWE-Agent and Terminus 2 ATIF output. */
export function measureHarborAgentCost(
  files: Map<string, string>,
  result: unknown,
  matches: (value: unknown) => boolean,
): HarborAgentCostMeasurement | undefined {
  const agent = readAgentSteps(files, matches);
  if (!agent) return undefined;
  const { steps, modelVerified } = agent;
  const totals = record(record(result).agent_result);
  if (
    !isCount(totals.n_input_tokens) ||
    !isCount(totals.n_cache_tokens) ||
    !isCount(totals.n_output_tokens) ||
    totals.n_cache_tokens > totals.n_input_tokens
  )
    return { modelVerified };

  const calls = steps.map(parseAtifStep);
  const wholeCalls = calls.every((call): call is HarborCallUsage => call !== undefined)
    ? calls
    : undefined;
  if (!wholeCalls) return { modelVerified };
  const cacheWritesObserved = wholeCalls.every((call) => call.cacheWritesObserved);
  const writes = wholeCalls.reduce((sum, call) => sum + call.cacheWrite, 0);
  if (writes > totals.n_input_tokens - totals.n_cache_tokens) return { modelVerified };
  const usage: TokenUsage = {
    input: totals.n_input_tokens - totals.n_cache_tokens - writes,
    output: totals.n_output_tokens,
    cacheRead: totals.n_cache_tokens,
    cacheWrite: writes,
  };
  const requests = sameUsage(sumUsage(wholeCalls), usage) ? wholeCalls : undefined;
  const reportedCost = harborCallsCost(wholeCalls, usage, totals.cost_usd);
  const largestPrompt = requests
    ? Math.max(0, ...requests.map((call) => call.input + call.cacheRead))
    : undefined;
  return {
    modelVerified,
    tokenUsage: usage,
    ...(requests ? { requests } : {}),
    ...(largestPrompt === undefined ? {} : { largestPrompt }),
    ...(reportedCost === undefined ? {} : { reportedCost }),
    referenceRatesComplete: cacheWritesObserved,
  };
}
