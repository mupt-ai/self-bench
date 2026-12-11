import { findModel, models } from "../contracts/models.js";
import { trialPassed } from "../contracts/scoring.js";
import type { TaskState } from "../db/task-record.js";
import type { TaskRecord } from "../db/tasks.js";
import { scoreCohort } from "../evaluation/scoring.js";
import type { Setting, SettingResults } from "./release-results.js";
import type { ReleaseSetting } from "./release-types.js";

/**
 * The release rule as pure functions. The releaser ticks settings; the task set is every
 * approved task all of them have a result for; scores are over exactly that set.
 */

/**
 * A task of the line in any state, deleted ones included: a repository's, a group member's, or a
 * public benchmark's, which has no difficulty or pull request.
 */
export interface ReleaseTask
  extends Pick<
    TaskRecord,
    "runId" | "taskId" | "sourcePr" | "sourceUrl" | "reason" | "review" | "bundleKey"
  > {
  difficulty?: TaskRecord["difficulty"];
  /** On a group's release, the member repository (`owner/name`) the task is from. */
  repository?: string;
  /** `evaluationTaskKey(runId, taskId)`. */
  key: string;
  /** The app's task state, or "deleted" for a deleted task. */
  state: TaskState | "deleted";
  /** Whether a release may use it: see `runnable()`. */
  runnable: boolean;
}

/** What the line's current release recorded, for the default ticks. */
export interface PreviousRelease {
  tasks: readonly string[];
  settings: readonly string[];
  declined: readonly string[];
}

/** A setting the dialog can offer, with the approved tasks it has a result for; never empty. */
export interface Candidate extends SettingResults {
  coverage: Set<string>;
}

/** Runnable task keys in a stable order: the only tasks a release can include. */
export function approvedKeys(tasks: readonly ReleaseTask[]): string[] {
  return tasks
    .filter((task) => task.runnable)
    .map((task) => task.key)
    .sort();
}

/** Settings with at least one result on an approved task, in id order, then key order. */
export function candidates(
  bySetting: ReadonlyMap<string, SettingResults>,
  approved: readonly string[],
): Candidate[] {
  const allowed = new Set(approved);
  return [...bySetting.values()]
    .map((entry) => ({
      ...entry,
      coverage: new Set([...entry.results.keys()].filter((key) => allowed.has(key))),
    }))
    .filter((entry) => entry.coverage.size > 0)
    .sort((left, right) => left.setting.id.localeCompare(right.setting.id));
}

const covers = (candidate: Candidate, tasks: Iterable<string>) => {
  for (const task of tasks) if (!candidate.coverage.has(task)) return false;
  return true;
};

/** The settings pre-ticked when the dialog opens: those covering what remains of the current
 * release's task set, minus the ones declined last time. */
export function defaultTicks(
  all: readonly Candidate[],
  approved: readonly string[],
  previous: PreviousRelease | undefined,
): string[] {
  const allowed = new Set(approved);
  const base = (previous?.tasks ?? []).filter((task) => allowed.has(task));
  // Every setting covers the empty set, so an empty base must not pre-tick anything.
  if (base.length === 0) return [];
  const declined = new Set(previous?.declined.map(currentKey) ?? []);
  const released = new Set(previous?.settings ?? []);
  return all
    .filter(
      (entry) =>
        covers(entry, base) &&
        !declined.has(entry.setting.key) &&
        // A saved harness's setting starts ticked only once its publisher has released it.
        (!entry.setting.condition || released.has(entry.setting.key)),
    )
    .map((entry) => entry.setting.key);
}

/** Convert a stored pre-merge setting key to its model / harness / reasoning identity. */
function currentKey(key: string): string {
  try {
    const parts: unknown = JSON.parse(key);
    if (!Array.isArray(parts) || parts.length < 5) return key;
    const [model, harness, provider, , reasoning] = parts;
    if (typeof model !== "string" || typeof harness !== "string" || typeof reasoning !== "string")
      return key;
    const catalog = findModel(model) ?? models.find((entry) => entry.openRouter === model);
    return JSON.stringify([
      provider === "custom" ? `custom/${model}` : (catalog?.id ?? model),
      harness,
      reasoning,
    ]);
  } catch {
    return key;
  }
}

/** Every approved task that all of `chosen` cover. Empty when nothing is chosen. */
export function taskSet(
  chosen: readonly Pick<Candidate, "coverage">[],
  approved: readonly string[],
): string[] {
  if (chosen.length === 0) return [];
  return approved.filter((task) => chosen.every((entry) => entry.coverage.has(task)));
}

/** How many settings must have a result on a task before none passing it points at its tests. */
export const UNSOLVED_MINIMUM = 3;

/**
 * Tasks at least `UNSOLVED_MINIMUM` settings have a result for and none passed, with how many
 * settings that is: their hidden tests may fail correct solutions, so a person should check them.
 * `settings` lists each setting's results as task key and whether it passed.
 */
export function unsolvedTasks(
  settings: Iterable<Iterable<readonly [task: string, passed: boolean]>>,
): Map<string, number> {
  const tried = new Map<string, number>();
  const passed = new Set<string>();
  for (const results of settings) {
    for (const [task, pass] of results) {
      tried.set(task, (tried.get(task) ?? 0) + 1);
      if (pass) passed.add(task);
    }
  }
  return new Map(
    [...tried].filter(([task, count]) => count >= UNSOLVED_MINIMUM && !passed.has(task)),
  );
}

/** `unsolvedTasks` over the settings' results on approved tasks. */
export function unsolvedCandidates(all: readonly Candidate[]): Map<string, number> {
  return unsolvedTasks(
    all.map((entry) =>
      [...entry.coverage].map((task) => {
        const trial = entry.results.get(task)?.trial;
        return [task, trial ? trialPassed(trial) : false] as const;
      }),
    ),
  );
}

/** Settings that cover the task set but were not chosen. */
export function declinedFor(
  all: readonly Candidate[],
  chosen: ReadonlySet<string>,
  tasks: readonly string[],
): string[] {
  return all
    .filter((entry) => !chosen.has(entry.setting.key) && covers(entry, tasks))
    .map((entry) => entry.setting.key);
}

/** Settings no other setting beats on both cost (lower) and accuracy (higher). */
export function frontierOf<T extends { id: string; accuracy: number; costPerTaskUsd: number }>(
  settings: readonly T[],
): Set<string> {
  return new Set(
    settings
      .filter(
        (setting) =>
          !settings.some(
            (other) =>
              other.costPerTaskUsd <= setting.costPerTaskUsd &&
              other.accuracy >= setting.accuracy &&
              (other.costPerTaskUsd < setting.costPerTaskUsd || other.accuracy > setting.accuracy),
          ),
      )
      .map((setting) => setting.id),
  );
}

function publicSetting(
  setting: Setting,
): Omit<
  ReleaseSetting,
  | "tasks"
  | "passed"
  | "attempted"
  | "graded"
  | "errors"
  | "unpriced"
  | "accuracy"
  | "costPerTaskUsd"
  | "totalCostUsd"
  | "costedTasks"
  | "minutesPerTask"
  | "onFrontier"
> {
  const customHarness = harnessNameOf(setting.condition);
  const ablation = setting.condition?.environment?.name;
  return {
    id: setting.id,
    model: { catalogId: setting.catalogId, name: setting.modelName, label: setting.label },
    harness: setting.harness,
    reasoningLevel: setting.reasoningLevel,
    provider: setting.provider,
    custom: setting.custom,
    ...(ablation !== undefined ? { ablation } : {}),
    ...(customHarness !== undefined ? { customHarness } : {}),
  };
}

/**
 * The saved harness a condition runs under, by its own name: a condition with an environment is
 * named `Harness · Environment` (or just the environment, for an ablation on the harness as it is),
 * and only the harness part is the saved harness.
 */
function harnessNameOf(condition: Setting["condition"]): string | undefined {
  if (!condition) return undefined;
  const environment = condition.environment?.name;
  if (environment === undefined) return condition.name;
  if (condition.name === environment) return undefined;
  const suffix = ` · ${environment}`;
  return condition.name.endsWith(suffix) ? condition.name.slice(0, -suffix.length) : condition.name;
}

/**
 * Each chosen setting's aggregates over exactly `tasks`, with the frontier marked.
 * With `strict` (intersection mode), every setting must have an eligible result on every task;
 * with `strict: false` (fixed-cohort mode), headline accuracy stays pinned to `tasks.length` while
 * `attempted`, `graded`, `errors`, and `unpriced` report coverage and non-gradable attempts.
 */
export function scores(
  chosen: readonly Candidate[],
  tasks: readonly string[],
  options: { strict?: boolean } = {},
): ReleaseSetting[] {
  const strict = options.strict ?? true;
  const scored = chosen.map((entry) => {
    const cohort = scoreCohort(tasks, entry.results, entry.latest);
    if (strict && cohort.graded < tasks.length) {
      const missing = tasks.find((task) => !entry.results.has(task));
      throw new Error(`setting ${entry.setting.id} lacks task ${missing ?? ""}`);
    }
    return {
      ...publicSetting(entry.setting),
      tasks: cohort.cohort,
      passed: cohort.passed,
      attempted: cohort.attempted,
      graded: cohort.graded,
      errors: cohort.errors,
      unpriced: cohort.unpriced,
      accuracy: cohort.accuracy,
      costPerTaskUsd: cohort.costPerTaskUsd,
      totalCostUsd: cohort.totalCostUsd,
      costedTasks: cohort.costedTasks,
      ...(cohort.minutesPerTask !== undefined ? { minutesPerTask: cohort.minutesPerTask } : {}),
      onFrontier: false,
    };
  });
  // The frontier is the tasks as they are, under each harness as it ships: a repo ablation ran
  // other tasks and a saved harness is a variant, so neither may displace a model from it, nor
  // become a card's pick or a page's headline (directory.ts, seo.ts).
  const frontier = frontierOf(
    scored.filter(
      (setting) => setting.costedTasks > 0 && !setting.ablation && !setting.customHarness,
    ),
  );
  return scored.map((setting) => ({ ...setting, onFrontier: frontier.has(setting.id) }));
}
