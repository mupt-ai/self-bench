import { harborCallsCost, harborCallUsage } from "../../harnesses/harbor/cost.js";
import { isCount, record } from "../trials/output.js";
import type { TokenUsage } from "../types.js";
import { type RequestUsage, sameUsage, sumUsage } from "./requests.js";
import { readAgentSteps } from "./trajectory.js";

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
  const { trajectory, steps, modelVerified } = agent;
  const totals = record(record(result).agent_result);
  if (
    !isCount(totals.n_input_tokens) ||
    !isCount(totals.n_cache_tokens) ||
    !isCount(totals.n_output_tokens) ||
    totals.n_cache_tokens > totals.n_input_tokens
  )
    return { modelVerified };

  let cacheWritesObserved = true;
  const calls = steps.map((step): RequestUsage | undefined => {
    const metrics = record(step.metrics);
    const extra = record(metrics.extra);
    const stepExtra = record(step.extra);
    const details = record(extra.prompt_tokens_details ?? stepExtra.prompt_tokens_details);
    if (!isCount(metrics.prompt_tokens) || !isCount(metrics.completion_tokens)) return undefined;
    const cached = metrics.cached_tokens ?? details.cached_tokens ?? 0;
    const reportedWrites =
      extra.cache_write_input_tokens ??
      extra.cache_creation_input_tokens ??
      details.cache_creation_tokens;
    const written = reportedWrites ?? 0;
    if (reportedWrites === undefined) cacheWritesObserved = false;
    if (!isCount(cached) || !isCount(written) || cached + written > metrics.prompt_tokens)
      return undefined;
    return {
      input: metrics.prompt_tokens - cached - written,
      output: metrics.completion_tokens,
      cacheRead: cached,
      cacheWrite: written,
    };
  });
  const wholeCalls = calls.every((call): call is RequestUsage => call !== undefined)
    ? calls
    : undefined;
  const writes = wholeCalls?.reduce((sum, call) => sum + call.cacheWrite, 0);
  if (writes === undefined || writes > totals.n_input_tokens - totals.n_cache_tokens)
    return { modelVerified };
  const usage: TokenUsage = {
    input: totals.n_input_tokens - totals.n_cache_tokens - writes,
    output: totals.n_output_tokens,
    cacheRead: totals.n_cache_tokens,
    cacheWrite: writes,
  };
  const requests = wholeCalls && sameUsage(sumUsage(wholeCalls), usage) ? wholeCalls : undefined;
  const harborCalls = harborCallUsage(trajectory);
  const reportedCost = harborCallsCost(harborCalls, usage, totals.cost_usd);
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
