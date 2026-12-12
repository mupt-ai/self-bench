import { findModel, nativePricing } from "../../contracts/models.js";
import { type RequestUsage, requestsCost } from "../../gateway/request-cost.js";
import { isCount, record } from "../trials/output.js";
import type { TokenUsage } from "../types.js";

export interface MuseCodeCostMeasurement {
  modelVerified: boolean;
  tokenUsage: TokenUsage;
  apiCostUsd?: number;
}

interface AtifCall extends RequestUsage {
  model: unknown;
}

function parseAtifCalls(
  files: Map<string, string>,
  totals: Record<string, unknown>,
): { usage: TokenUsage; calls: AtifCall[] } | undefined {
  const text = [...files].find(([name]) => name.endsWith("/trajectory.json"))?.[1];
  if (!text) return undefined;
  let trajectory: Record<string, unknown>;
  try {
    trajectory = record(JSON.parse(text));
  } catch {
    return undefined;
  }
  const steps = Array.isArray(trajectory.steps) ? trajectory.steps.map(record) : [];
  const rawCalls = steps.filter((step) => step.source === "agent" && step.metrics);
  if (!rawCalls.length) return undefined;
  const calls: AtifCall[] = [];
  const usage: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const step of rawCalls) {
    const metrics = record(step.metrics);
    const extra = record(metrics.extra);
    const details = record(extra.prompt_tokens_details ?? record(step.extra).prompt_tokens_details);
    const prompt = metrics.prompt_tokens;
    const output = metrics.completion_tokens;
    const cached = metrics.cached_tokens ?? details.cached_tokens ?? 0;
    const written =
      extra.cache_write_input_tokens ??
      extra.cache_creation_input_tokens ??
      details.cache_creation_tokens ??
      0;
    const hour = record(extra.cache_creation).ephemeral_1h_input_tokens ?? 0;
    if (
      !isCount(prompt) ||
      !isCount(output) ||
      !isCount(cached) ||
      !isCount(written) ||
      !isCount(hour) ||
      hour > written ||
      cached + written > prompt
    )
      return undefined;
    const input = prompt - cached - written;
    calls.push({
      input,
      output,
      cacheRead: cached,
      cacheWrite: written,
      hourCacheWrite: hour,
      model: step.model_name,
    });
    usage.input += input;
    usage.output += output;
    usage.cacheRead += cached;
    usage.cacheWrite += written;
  }
  if (
    totals.n_input_tokens !== usage.input + usage.cacheRead + usage.cacheWrite ||
    totals.n_output_tokens !== usage.output ||
    totals.n_cache_tokens !== usage.cacheRead
  )
    return undefined;
  return { usage, calls };
}

function pricingFor(name: unknown) {
  if (typeof name !== "string") return undefined;
  const model = findModel(name.replace(/^meta\//, ""));
  return model?.vendor === "meta" ? nativePricing(model) : undefined;
}

/** Measures direct Meta Muse Code trials from their ATIF trajectory at Meta list rates. */
export function measureMuseCodeCost(
  files: Map<string, string>,
  result: unknown,
): MuseCodeCostMeasurement | undefined {
  const measured = parseAtifCalls(files, record(record(result).agent_result));
  if (!measured) return undefined;
  let apiCostUsd = 0;
  for (const request of measured.calls) {
    if (request.input + request.output + request.cacheRead + request.cacheWrite === 0) continue;
    const pricing = pricingFor(request.model);
    if (!pricing) return { modelVerified: false, tokenUsage: measured.usage };
    const cost = requestsCost(pricing, [request]);
    if (cost === undefined) return { modelVerified: true, tokenUsage: measured.usage };
    apiCostUsd += cost;
  }
  return { modelVerified: true, tokenUsage: measured.usage, apiCostUsd };
}
