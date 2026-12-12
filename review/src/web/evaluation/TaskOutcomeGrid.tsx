import {
  ResultsMatrix,
  type ResultsMatrixCell,
  type ResultsMatrixRow,
} from "../primitives/ResultsMatrix";
import type { AcceptedTask } from "./RepoRuns";
import { MeanScore } from "./ResultScores";
import { missingTasks } from "./results-coverage";
import type { Configuration, TaskResult } from "./results-model";
import { configurationColor, configurationDetail } from "./results-presentation";
import { formatScore, gradedScore } from "./results-scores";

export interface OutcomeGridTask {
  key: string;
  /** The batch the task came from, for its page. */
  runId: string;
  id: string;
}

/** A task's pull request number, for ordering and its column heading. */
const prNumber = (taskId: string) => /(?:^|-)pr-(\d+)/.exec(taskId)?.[1];

export function outcomeGridTasks(configurations: readonly Configuration[]): OutcomeGridTask[] {
  const tasks = new Map<string, OutcomeGridTask>();
  for (const configuration of configurations) {
    for (const batch of configuration.batches) {
      for (const result of batch.results) {
        if (!tasks.has(result.task))
          tasks.set(result.task, {
            key: result.task,
            runId: result.trial.runId,
            id: result.trial.taskId,
          });
      }
    }
  }
  // By pull request number, as a run's task list orders them, then by id.
  const order = (task: OutcomeGridTask) => Number(prNumber(task.id) ?? Number.POSITIVE_INFINITY);
  return [...tasks.values()].sort((a, b) => order(a) - order(b) || a.id.localeCompare(b.id));
}

/** A configuration's attempts at a task, oldest first. */
function attemptsAt(configuration: Configuration, taskKey: string): TaskResult[] {
  return configuration.batches
    .flatMap((batch) => batch.results.filter((result) => result.task === taskKey))
    .sort((a, b) => a.run.createdAt.localeCompare(b.run.createdAt));
}

function cellOf(attempts: readonly TaskResult[]): ResultsMatrixCell | undefined {
  if (!attempts.length) return undefined;
  const count = (outcome: TaskResult["outcome"]) =>
    attempts.filter((result) => result.outcome === outcome).length;
  const passed = count("passed");
  const failed = count("failed");
  const errored = count("error");
  return { passed, failed, errored, other: attempts.length - passed - failed - errored };
}

/**
 * The share of some attempts that passed, counting errors as failures, or undefined when none has
 * finished: running, queued, cancelled and unscored attempts don't count.
 */
function passShare(attempts: Iterable<readonly TaskResult[]>): number | undefined {
  let passed = 0;
  let counted = 0;
  for (const list of attempts)
    for (const { outcome } of list) {
      if (outcome === "passed") passed += 1;
      if (outcome === "passed" || outcome === "failed" || outcome === "error") counted += 1;
    }
  return counted ? passed / counted : undefined;
}

/** `entries` by their share, highest first or lowest first, those without one last; ties keep their order. */
function byShare<T>(
  entries: readonly T[],
  shareOf: (entry: T) => number | undefined,
  highest: boolean,
) {
  const shares = new Map(entries.map((entry) => [entry, shareOf(entry)]));
  const key = (entry: T) => {
    const share = shares.get(entry);
    return share === undefined ? Number.POSITIVE_INFINITY : highest ? -share : share;
  };
  return [...entries].sort((a, b) => key(a) - key(b));
}

/**
 * The attempt a box opens: the latest failure, since that is the one worth explaining, else the
 * latest pass, else the latest attempt of any kind.
 */
function attemptToOpen(attempts: readonly TaskResult[]): TaskResult | undefined {
  const latest = (outcome: TaskResult["outcome"]) =>
    attempts.findLast((result) => result.outcome === outcome);
  return latest("failed") ?? latest("passed") ?? attempts.at(-1);
}

/**
 * Every configuration's attempts at every task, one box each, shaded by how many passed. The
 * configurations that passed most come first, and the tasks passed least: the hardest at the left.
 */
export function TaskOutcomeGrid({
  configurations: listed,
  tasks: given,
  showScores = false,
  accepted,
  onOpenTask,
  onOpenAudit,
}: {
  configurations: readonly Configuration[];
  tasks: readonly OutcomeGridTask[];
  showScores?: boolean;
  accepted?: readonly AcceptedTask[] | undefined;
  onOpenTask(result: TaskResult): void;
  /** Opens a task's own dialog, from its column's tick. */
  onOpenAudit(task: OutcomeGridTask): void;
}) {
  if (!given.length) return null;
  const attempts = new Map(
    listed.map((configuration) => [
      configuration.key,
      new Map(given.map((task) => [task.key, attemptsAt(configuration, task.key)])),
    ]),
  );
  const configurations = byShare(
    listed,
    (configuration) => passShare(attempts.get(configuration.key)?.values() ?? []),
    true,
  );
  const tasks = byShare(
    given,
    (task) =>
      passShare(
        listed.map((configuration) => attempts.get(configuration.key)?.get(task.key) ?? []),
      ),
    false,
  );
  const counted = new Map(
    listed.map(({ key, latest }) => [key, new Map(latest.map((result) => [result.task, result]))]),
  );
  const rows: ResultsMatrixRow[] = configurations.map((configuration) => ({
    id: configuration.key,
    label: configuration.label,
    detail: configurationDetail(configuration),
    color: configurationColor(configuration),
    ...(showScores
      ? {
          metric: (
            <MeanScore
              trials={configuration.latest.map(({ trial }) => trial)}
              total={configuration.latest.length + missingTasks(configuration, accepted).length}
            />
          ),
        }
      : {}),
  }));

  return (
    <ResultsMatrix
      titled={false}
      wideCells={showScores}
      rows={rows}
      tasks={tasks.map((task) => {
        const number = prNumber(task.id);
        return { id: task.key, label: task.id, head: number ? `#${number}` : task.id };
      })}
      empty="cross"
      renderHead={({ task: { id }, className, children }) => {
        const task = tasks.find((entry) => entry.key === id);
        if (!task) return null;
        return (
          <button
            type="button"
            aria-label={`Audit ${task.id}`}
            className={`cursor-pointer ${className}`}
            onClick={() => onOpenAudit(task)}
          >
            {children}
          </button>
        );
      }}
      cell={(configurationKey, taskKey) =>
        cellOf(attempts.get(configurationKey)?.get(taskKey) ?? [])
      }
      renderBox={({ rowId, task, className, label, children }) => {
        const result = showScores
          ? counted.get(rowId)?.get(task.id)
          : attemptToOpen(attempts.get(rowId)?.get(task.id) ?? []);
        const score = showScores && result ? gradedScore(result.trial) : undefined;
        const cellLabel = score === undefined ? label : `${label}, Score ${formatScore(score)}`;
        return (
          <button
            type="button"
            aria-label={cellLabel}
            title={cellLabel}
            className={`cursor-pointer ${className}${score === undefined ? "" : " text-[11px] tabular-nums text-foreground"}`}
            onClick={() => result && onOpenTask(result)}
          >
            {score === undefined ? (
              children
            ) : (
              <span className="rounded-sm bg-background px-1">{formatScore(score)}</span>
            )}
          </button>
        );
      }}
    />
  );
}
