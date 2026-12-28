import { eligibleTrial } from "../../../src/evaluation/eligible";
import { scoreCohort, type TrialAttempt } from "../../../src/evaluation/scoring";
import type { BenchmarkPoint } from "../../shared/evaluation/benchmark";
import type { Configuration, TaskResult } from "./results-model";
import { summarizeScores } from "./results-scores";
import { trialParam } from "./results-view";

/**
 * The chart's points: one per chosen configuration, computed through `scoreCohort`
 * (`src/evaluation/scoring.ts`) so chart scores agree with public releases and link back to the
 * exact scored runs and attempts.
 */

/** A configuration the chart can plot, and the accepted tasks, by key, it has a usable result on. */
export interface ChartOption {
  configuration: Configuration;
  coverage: Set<string>;
}

/** A configuration's eligible and latest attempts, keyed by task key. */
function attemptMaps(configuration: Configuration) {
  const eligible = new Map<string, TrialAttempt>();
  const latest = new Map<string, TrialAttempt>();
  const toAttempt = (result: TaskResult): TrialAttempt => ({
    run: result.run,
    trial: result.trial,
    index: result.trialIndex ?? result.run.trials.indexOf(result.trial),
  });
  for (const result of configuration.latest) {
    const attempt = toAttempt(result);
    latest.set(result.task, attempt);
    if (eligibleTrial(result.trial)) eligible.set(result.task, attempt);
  }
  return { eligible, latest };
}

/** The configurations with a usable result on some accepted task. */
export function chartOptions(
  configurations: readonly Configuration[],
  accepted: readonly string[],
): ChartOption[] {
  return configurations.flatMap((configuration) => {
    const { eligible } = attemptMaps(configuration);
    const coverage = new Set(accepted.filter((task) => eligible.has(task)));
    return coverage.size ? [{ configuration, coverage }] : [];
  });
}

/**
 * The options charted until some are chosen: of the groups made of one option and every option
 * covering its tasks, the one with the most results (points times tasks), more tasks winning a
 * tie. So one configuration that ran little doesn't shrink everyone's tasks to a handful, and one
 * that ran everything doesn't chart alone.
 */
function defaultPicks(options: readonly ChartOption[]): ChartOption[] {
  let best: { group: ChartOption[]; tasks: number } = { group: [], tasks: 0 };
  for (const seed of options) {
    const group = options.filter((option) =>
      [...seed.coverage].every((task) => option.coverage.has(task)),
    );
    const tasks = seed.coverage.size;
    const results = group.length * tasks;
    const bestResults = best.group.length * best.tasks;
    if (results > bestResults || (results === bestResults && tasks > best.tasks))
      best = { group, tasks };
  }
  return best.group;
}

/**
 * The options to chart, in the order offered: the saved choice's that are still offered, or the
 * default when nothing was saved or none of it is offered anymore. Clearing every box is saved
 * as a choice, and charts nothing.
 */
export function chosenOptions(
  options: readonly ChartOption[],
  saved: readonly string[] | undefined,
): ChartOption[] {
  const keys = new Set(saved);
  const kept = options.filter((option) => keys.has(option.configuration.key));
  if (saved && (kept.length || !saved.length)) return kept;
  return defaultPicks(options);
}

/** A configuration's point scored over `tasks` through `scoreCohort`, linking exact scored runs. */
export function configurationPoint(
  configuration: Configuration,
  tasks: readonly string[],
): BenchmarkPoint | undefined {
  if (!tasks.length) return undefined;
  const { eligible, latest } = attemptMaps(configuration);
  const scored = scoreCohort(tasks, eligible, latest);
  if (!scored.graded) return undefined;
  const createdByRun = new Map(configuration.batches.map((batch) => [batch.id, batch.createdAt]));
  const runIds = [...new Set(scored.attempts.map((attempt) => attempt.runId))].sort(
    (left, right) =>
      (createdByRun.get(right) ?? "").localeCompare(createdByRun.get(left) ?? "") ||
      right.localeCompare(left),
  );
  const { mean } = summarizeScores(
    scored.attempts.flatMap(({ task }) => eligible.get(task)?.trial ?? []),
  );
  const firstAttempt = scored.attempts.length === 1 ? scored.attempts[0] : undefined;
  const single = firstAttempt ? eligible.get(firstAttempt.task) : undefined;
  return {
    id: configuration.key,
    runId: runIds[0] ?? configuration.batches.at(-1)?.id ?? "",
    runIds,
    ...(single ? { attemptParam: trialParam(single.run, single.trial) } : {}),
    name: `${configuration.label} · ${configuration.thinking ?? "unrecorded effort"}`,
    modelLabel: configuration.label,
    provider: configuration.provider,
    model: configuration.modelName,
    thinking: configuration.thinking ?? "default",
    harness: configuration.harness,
    accuracy: scored.accuracy,
    ...(mean !== undefined ? { meanScore: mean } : {}),
    cost: scored.costPerTaskUsd,
    ...(scored.minutesPerTask !== undefined ? { minutes: scored.minutesPerTask } : {}),
    tasks: scored.cohort,
    graded: scored.graded,
    attempted: scored.attempted,
    errors: scored.errors,
    unpriced: scored.unpriced,
    datasetKey: String(scored.cohort),
  };
}
