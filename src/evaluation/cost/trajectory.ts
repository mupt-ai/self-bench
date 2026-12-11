import { isCount, record } from "../trials/output.js";
import type { TokenUsage } from "../types.js";

/** Harbor's ATIF trajectory in a trial's files, parsed; undefined when it is missing or not JSON. */
export function readTrajectory(files: Map<string, string>): Record<string, unknown> | undefined {
  const text = [...files].find(([name]) => name.endsWith("/trajectory.json"))?.[1];
  if (!text) return undefined;
  try {
    return record(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/**
 * A trajectory's agent steps, and whether the model `matches` accepts ran every one of them. A
 * step names its own model, else the trajectory's agent does; no agent steps verify nothing.
 */
export function readAgentSteps(
  files: Map<string, string>,
  matches: (value: unknown) => boolean,
):
  | {
      trajectory: Record<string, unknown>;
      steps: Record<string, unknown>[];
      modelVerified: boolean;
    }
  | undefined {
  const trajectory = readTrajectory(files);
  if (!trajectory) return undefined;
  const steps = Array.isArray(trajectory.steps)
    ? trajectory.steps.map(record).filter((step) => step.source === "agent")
    : [];
  const modelVerified =
    steps.length > 0 &&
    steps.every((step) => matches(step.model_name ?? record(trajectory.agent).model_name));
  return { trajectory, steps, modelVerified };
}

export interface HarborCallUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The part of `cacheWrite` Claude Code cached for an hour. */
  hourCacheWrite: number;
  /** Whether the step explicitly reported cache write tokens (even if 0). */
  cacheWritesObserved: boolean;
  model: unknown;
  cost?: number;
}

/** Parses one ATIF agent step's metrics into token buckets, or undefined if incomplete or invalid. */
export function parseAtifStep(step: Record<string, unknown>): HarborCallUsage | undefined {
  const metrics = record(step.metrics);
  const extra = record(metrics.extra);
  const stepExtra = record(step.extra);
  const details = record(extra.prompt_tokens_details ?? stepExtra.prompt_tokens_details);
  const prompt = metrics.prompt_tokens;
  const output = metrics.completion_tokens;
  // Harbor's Codex adapter omits cached_tokens when a call read nothing from cache.
  const cached = metrics.cached_tokens ?? details.cached_tokens ?? 0;
  // Codex names its writes one way, Claude Code (split by cache lifetime) another.
  const reportedWrites =
    extra.cache_write_input_tokens ??
    extra.cache_creation_input_tokens ??
    details.cache_creation_tokens;
  const written = reportedWrites ?? 0;
  const hour = record(extra.cache_creation).ephemeral_1h_input_tokens ?? 0;
  const cost = metrics.cost_usd;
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
  return {
    input: prompt - cached - written,
    output,
    cacheRead: cached,
    cacheWrite: written,
    hourCacheWrite: hour,
    cacheWritesObserved: reportedWrites !== undefined,
    model: step.model_name,
    ...(typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? { cost } : {}),
  };
}

/** Per-agent-request token buckets from Harbor's trajectory, or undefined if incomplete. */
export function harborCallUsage(
  trajectory: Record<string, unknown>,
): HarborCallUsage[] | undefined {
  const steps = Array.isArray(trajectory.steps) ? trajectory.steps.map(record) : [];
  const calls = steps.filter((step) => step.source === "agent" && step.metrics);
  if (!calls.length) return undefined;
  const usage: HarborCallUsage[] = [];
  for (const step of calls) {
    const parsed = parseAtifStep(step);
    if (!parsed) return undefined;
    usage.push(parsed);
  }
  return usage;
}

/**
 * Harbor's Codex requests. Codex can report one request's usage twice, and Harbor then records it
 * on two steps; the repeat is not a request of its own (Codex's totals count it once), so a step
 * whose usage matches the previous one's exactly is dropped.
 */
export function codexCallUsage(trajectory: Record<string, unknown>): HarborCallUsage[] | undefined {
  return harborCallUsage(trajectory)?.filter(
    (call, index, calls) =>
      !(
        index > 0 &&
        call.input === calls[index - 1]?.input &&
        call.output === calls[index - 1]?.output &&
        call.cacheRead === calls[index - 1]?.cacheRead &&
        call.cacheWrite === calls[index - 1]?.cacheWrite
      ),
  );
}

export function harborCallsCost(
  calls: readonly HarborCallUsage[] | undefined,
  usage: TokenUsage,
  total: unknown,
) {
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return undefined;
  if (!calls?.length || calls.some((call) => call.cost === undefined)) return undefined;
  const sums = calls.reduce(
    (sum, call) => ({
      input: sum.input + call.input,
      output: sum.output + call.output,
      cacheRead: sum.cacheRead + call.cacheRead,
      cacheWrite: sum.cacheWrite + call.cacheWrite,
      cost: sum.cost + (call.cost ?? 0),
    }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
  );
  if (
    sums.input !== usage.input ||
    sums.output !== usage.output ||
    sums.cacheRead !== usage.cacheRead ||
    sums.cacheWrite !== usage.cacheWrite ||
    Math.abs(sums.cost - total) > 1e-8
  )
    return undefined;
  return total;
}

export function harborCost(trajectory: Record<string, unknown>, usage: TokenUsage, total: unknown) {
  return harborCallsCost(codexCallUsage(trajectory), usage, total);
}
