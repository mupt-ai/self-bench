import { requestsCost } from "@mupt-ai/dari-gateway/models";
import type { ArtifactStore } from "../../artifacts/index.js";
import type { EvaluationScope } from "../../contracts/evaluation-scope.js";
import { HttpError } from "../../lib/http-error.js";
import { evaluationPrefix, getEvaluation, updateEvaluation } from "../store.js";
import { isCount, record } from "../trials/output.js";
import type { EvaluationRun, EvaluationTrial, TokenUsage } from "../types.js";

/** The totals Codex printed when it finished, from its `codex exec --json` log. */
function codexUsage(log: string): TokenUsage | undefined {
  const line = log
    .split("\n")
    .filter((each) => each.startsWith("{") && each.includes('"turn.completed"'))
    .at(-1);
  if (!line) return undefined;
  let usage: Record<string, unknown>;
  try {
    usage = record(record(JSON.parse(line)).usage);
  } catch {
    return undefined;
  }
  const { input_tokens: prompt, output_tokens: output } = usage;
  const cacheRead = usage.cached_input_tokens ?? 0;
  const cacheWrite = usage.cache_write_input_tokens ?? 0;
  if (!isCount(prompt) || !isCount(output) || !isCount(cacheRead) || !isCount(cacheWrite))
    return undefined;
  const input = prompt - cacheRead - cacheWrite;
  return input < 0 ? undefined : { input, output, cacheRead, cacheWrite };
}

/** Whether a trial finished on a private subscription before those runs recorded a cost. */
const unpriced = (trial: EvaluationTrial) =>
  trial.status === "completed" && trial.apiCostUsd === undefined && trial.harness === "codex";

async function measured(store: ArtifactStore, run: EvaluationRun, trial: EvaluationTrial) {
  const name = trial.artifacts.find((each) => each.endsWith("/agent/codex.txt"));
  const log = name && (await store.getByKey(`${evaluationPrefix(run, run.id)}artifacts/${name}`));
  const usage = log ? codexUsage(Buffer.from(log).toString("utf8")) : undefined;
  // The gateway counted these two for every run, so a log that disagrees is not this trial's whole use.
  if (
    !usage ||
    !run.pricing ||
    usage.input !== trial.tokenUsage?.input ||
    usage.output !== trial.tokenUsage.output
  )
    return undefined;
  // The log holds the trial's total, not its calls. Codex keeps each call under the size where
  // long-context rates start, so the total is priced at the standard ones.
  const { longContext: _, ...standard } = run.pricing;
  const cost = requestsCost(standard, [usage]);
  return cost === undefined ? undefined : { usage, cost };
}

/**
 * Gives a finished subscription run's trials the list-price cost they lack, from the token totals
 * in their Codex logs: until 2026-12-22 the gateway recorded those calls without their cached
 * tokens or a cost. Trials that have a cost never change, nor does any score. `skipped` trials
 * have none and no log that agrees with what the gateway counted.
 */
export async function fillCosts(
  store: ArtifactStore,
  scope: EvaluationScope,
  id: string,
): Promise<{ filled: number[]; skipped: number[] }> {
  const run = await getEvaluation(store, scope, id, { includeOutput: false });
  if (!run || run.deletedAt) throw new HttpError(404, "Evaluation not found");
  if (run.credentials?.subscriptionUserId === undefined || run.subagent)
    throw new HttpError(409, "Only a run on a private subscription can have its costs filled in.");
  if (!run.finishedAt) throw new HttpError(409, "Wait for this run to finish.");
  const costs = new Map<number, NonNullable<Awaited<ReturnType<typeof measured>>>>();
  const skipped: number[] = [];
  for (const [index, trial] of run.trials.entries()) {
    if (trial.status !== "completed" || trial.apiCostUsd !== undefined) continue;
    const found = unpriced(trial) ? await measured(store, run, trial) : undefined;
    if (found) costs.set(index, found);
    else skipped.push(index);
  }
  const filled: number[] = [];
  if (costs.size > 0)
    await updateEvaluation(store, scope, id, (latest) => {
      filled.length = 0;
      for (const [index, { usage, cost }] of costs) {
        const trial = latest.trials[index];
        if (!trial || !unpriced(trial)) continue;
        Object.assign(trial, {
          tokenUsage: usage,
          apiCostUsd: cost,
          costSource: "reference-rates",
        });
        filled.push(index);
      }
      return filled.length > 0 ? undefined : false;
    });
  return { filled, skipped };
}
