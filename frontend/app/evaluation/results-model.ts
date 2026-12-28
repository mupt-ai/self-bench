import type { ThinkingLevel } from "../../../src/contracts/models";
import type { CredentialInfo } from "../../../src/db/credentials";
import { costTotal } from "../../../src/evaluation/cost/total";
import {
  bestAttempt,
  type TrialAttempt,
  type TrialOutcome,
  trialOutcome,
} from "../../../src/evaluation/scoring";
import { trialMinutes } from "../../../src/evaluation/trials/attempt-minutes";

import type { EvaluationRun, EvaluationTrial, Harness } from "../../shared/api/evaluation";
import { type Identity, identityOf } from "./results-identity";
import { routeLabel } from "./results-presentation";
import { summarizeScores } from "./results-scores";

/**
 * The Results page's model: runs grouped by configuration (what a release calls a setting: model,
 * harness and reasoning, whatever route reached the model), each configuration's runs, and each
 * task's latest result, which is the one that counts.
 */

export type Outcome =
  | TrialOutcome
  /**
   * Accepted tasks the configuration has no result for, in the coverage view only: one accepted
   * before its last run that the run left out, or one accepted since.
   */
  | "unrun"
  | "added";

export interface TaskResult {
  run: EvaluationRun;
  trial: EvaluationTrial;
  /** Index of `trial` inside `run.trials`, matching `TrialAttempt.index`. */
  trialIndex?: number;
  /** The task's key: its source batch and task id. */
  task: string;
  outcome: Outcome;
  /** Minutes the trial took, or has been running. */
  minutes?: number;
  /** The task's result that counts instead of this one: a later one, or an earlier usable one. */
  replacedBy?: TaskResult;
}

/**
 * One run of a configuration and its results. A batch that ran the configuration twice, by
 * two routes, has two.
 */
export interface Batch {
  /** The run's id. */
  id: string;
  createdAt: string;
  startedBy: string;
  /** How the run reached the model. */
  route: string;
  /** In a repository group, the member repository whose own run this is. */
  source?: string;
  results: TaskResult[];
}

/** Outcome counts, and what they add up to, for a configuration's or a batch's results. */
export interface Tally {
  counts: Record<Outcome, number>;
  /** Tasks that finished: not running, queued or cancelled. */
  finished: number;
  /** Percent of the scored results that passed. */
  passRate?: number;
  score: ReturnType<typeof summarizeScores>;
  /** Mean model cost of the priced results. */
  costPerTask?: number;
}

export interface Configuration extends Tally {
  /** The release's setting key: model, harness and reasoning, with any condition and subagent model. */
  key: string;
  label: string;
  /** The model as a release names it: "vendor/model", or a custom endpoint's typed name. */
  modelName: string;
  /** The model's vendor, or `custom`; a model the catalog doesn't know keeps its route's provider. */
  provider: string;
  harness: Harness;
  thinking?: ThinkingLevel;
  /** The run condition it ran under; none for the tasks as they are. */
  condition?: { id: string; name: string };
  /** The model its subagents ran on, when not its own; its label names both. */
  subagent?: { catalogId: string; label: string };
  /** The Dari router it ran on, when not the default one; its label names it. */
  router?: { id: string; name: string };
  /** How its runs reached the model, in the order they were first used. */
  routes: string[];
  /** Oldest first. */
  batches: Batch[];
  /**
   * The result that counts for each task, in task order: its latest usable one, as a release takes
   * it, or while it has none, its latest of any kind.
   */
  latest: TaskResult[];
  /** Tasks being run again whose result that counts is an earlier one: still under way. */
  underway: TaskResult[];
  status: "running" | "queued" | "done" | "cancelled";
}

/**
 * A result under way: running, or queued in a run that has started, which may still be preparing
 * its sandboxes and task images.
 */
function inProgress(result: TaskResult): boolean {
  return (
    result.outcome === "running" || (result.outcome === "queued" && result.run.status === "running")
  );
}

function minutesBetween(from: string | undefined, to: string | number | undefined) {
  if (!from || to === undefined) return undefined;
  const ms = new Date(to).getTime() - new Date(from).getTime();
  return Number.isFinite(ms) && ms >= 0 ? ms / 60_000 : undefined;
}

export function outcomeOf(trial: EvaluationTrial): Outcome {
  return trialOutcome(trial);
}

const noOutcomes = (): Record<Outcome, number> => ({
  passed: 0,
  failed: 0,
  unscored: 0,
  error: 0,
  cancelled: 0,
  running: 0,
  queued: 0,
  unrun: 0,
  added: 0,
});

/** Counts, finished tasks, pass rate and cost per task of some results. */
export function tally(results: readonly TaskResult[]): Tally {
  const counts = noOutcomes();
  for (const result of results) counts[result.outcome] += 1;
  const scored = counts.passed + counts.failed;
  const finished = results.filter(({ trial }) => trial.status === "completed");
  const trials = finished.map(({ trial }) => trial);
  const costs = costTotal(trials);
  return {
    counts,
    score: summarizeScores(trials),
    finished: results.length - counts.running - counts.queued - counts.cancelled,
    ...(scored ? { passRate: (counts.passed / scored) * 100 } : {}),
    ...(costs.perTask !== undefined ? { costPerTask: costs.perTask } : {}),
  };
}

function batchesOf(
  results: readonly TaskResult[],
  routeOf: (run: EvaluationRun) => string,
): Batch[] {
  const batches = new Map<string, Batch>();
  for (const result of results) {
    const { run } = result;
    const batch = batches.get(run.id) ?? {
      id: run.id,
      createdAt: run.createdAt,
      startedBy: run.startedBy,
      route: routeOf(run),
      ...(run.sourceRepository ? { source: run.sourceRepository } : {}),
      results: [],
    };
    batches.set(run.id, batch);
    batch.results.push(result);
  }
  return [...batches.values()].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
}

function configurationOf(
  identity: Identity,
  results: TaskResult[],
  routeOf: (run: EvaluationRun) => string,
) {
  // Each task's latest usable result counts (shared `bestAttempt`), or while it has none, its
  // latest of any kind so errors and running tasks still show.
  const byTask = new Map<string, TaskResult[]>();
  for (const result of results) {
    byTask.set(result.task, [...(byTask.get(result.task) ?? []), result]);
  }
  const counted = [...byTask.values()].flatMap((tried) => {
    const chosen = bestAttempt(
      tried.map(
        (result): TrialAttempt => ({
          run: result.run,
          trial: result.trial,
          index: result.trialIndex ?? result.run.trials.indexOf(result.trial),
        }),
      ),
    );
    const counts = chosen
      ? tried.find(
          (result) =>
            result.run === chosen.run &&
            (result.trialIndex ?? result.run.trials.indexOf(result.trial)) === chosen.index,
        )
      : undefined;
    if (!counts) return [];
    for (const result of tried) if (result !== counts) result.replacedBy = counts;
    return [counts];
  });
  const latest = counted.sort(
    (a, b) => a.trial.taskId.localeCompare(b.trial.taskId) || a.task.localeCompare(b.task),
  );
  const totals = tally(latest);
  const { counts } = totals;
  const batches = batchesOf(results, routeOf);
  // An older stalled attempt does not keep the setting blocked after a newer score replaces it.
  // Keep genuine newer reruns visible even when an earlier usable result still counts.
  const underway = results.filter(
    (result) =>
      result.replacedBy &&
      inProgress(result) &&
      (!result.run.blocked || result.run.createdAt >= result.replacedBy.run.createdAt),
  );
  const configuration: Configuration = {
    ...identity,
    routes: [...new Set(batches.map((batch) => batch.route))],
    batches,
    latest,
    ...totals,
    underway,
    status: [...latest, ...underway].some(inProgress)
      ? "running"
      : counts.queued > 0
        ? "queued"
        : counts.cancelled > 0
          ? "cancelled"
          : "done",
  };
  return configuration;
}

/** Every configuration in the runs, the most recently started first. */
export function configurationsOf(
  runs: readonly EvaluationRun[],
  credentials: readonly CredentialInfo[],
  now: number = Date.now(),
): Configuration[] {
  const byId = new Map(credentials.map((credential) => [credential.id, credential]));
  const routeOf = (run: EvaluationRun) =>
    routeLabel(run, byId.get(run.credentials?.modelCredentialId ?? ""));
  const groups = new Map<string, { identity: Identity; results: TaskResult[] }>();
  const ordered = [...runs].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
  for (const run of ordered) {
    for (const harness of run.harnesses) {
      const identity = identityOf(run, harness);
      if (!identity) continue;
      const group = groups.get(identity.key) ?? { identity, results: [] };
      groups.set(identity.key, group);
      for (const [trialIndex, trial] of run.trials.entries()) {
        if (trial.harness !== harness) continue;
        // A finished trial's time is its agent's, where it has one (trialMinutes).
        const minutes = trial.finishedAt
          ? trialMinutes(trial)
          : minutesBetween(trial.startedAt, trial.status === "running" ? now : undefined);
        group.results.push({
          run,
          trial,
          trialIndex,
          task: `${trial.runId}/${trial.taskId}`,
          outcome: outcomeOf(trial),
          ...(minutes !== undefined ? { minutes } : {}),
        });
      }
    }
  }
  const lastStarted = (configuration: Configuration) =>
    configuration.batches.at(-1)?.createdAt ?? "";
  return [...groups.values()]
    .map(({ identity, results }) => configurationOf(identity, results, routeOf))
    .sort((a, b) => lastStarted(b).localeCompare(lastStarted(a)) || a.label.localeCompare(b.label));
}
