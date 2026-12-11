import { nonEligibleKind } from "../evaluation/scoring.js";
import type { ModelSummaryReport } from "../evaluation/summaries/model-summary.js";
import type { EvaluationRun } from "../evaluation/types.js";
import { canonicalJson, sha256 } from "../lib/hash.js";
import { detailOf, fingerprintOf, resultsOf } from "./release-detail.js";
import { type CredentialFacts, resultsBySetting, type Setting } from "./release-results.js";
import {
  approvedKeys,
  type Candidate,
  candidates,
  declinedFor,
  defaultTicks,
  type PreviousRelease,
  type ReleaseTask,
  scores,
  taskSet,
  unsolvedCandidates,
} from "./release-rule.js";
import { summariesFor } from "./release-summaries.js";
import {
  RELEASE_SCHEMA_VERSION,
  type ReleasePayload,
  type ReleasePublisher,
  type ReleaseRepository,
} from "./release-types.js";

/** Everything the rule reads, gathered by the route. */
export interface ReleaseInputs {
  tasks: readonly ReleaseTask[];
  runs: readonly EvaluationRun[];
  credentials: ReadonlyMap<string, CredentialFacts>;
  /** The line's current release, if any. */
  previous?: PreviousRelease;
  /** Task keys released by any earlier row of the line, to label added tasks as returning. */
  everReleased: ReadonlySet<string>;
  /** The line's head; part of the fingerprint, so a teammate's release is noticed. */
  headId?: string;
  /** The line's current release; part of the fingerprint, so a withdrawal is noticed too. */
  currentId?: string;
}

/** A setting as the release dialog lists it. Index arrays point into `preview.tasks`. */
interface PreviewSetting extends Omit<Setting, "key"> {
  key: string;
  coverage: number[];
  /** Approved tasks with any attempt (eligible, error, unpriced, running, etc.). */
  attempted?: number[];
  /** Approved tasks with no eligible result whose latest attempt errored or failed verification. */
  errors?: number[];
  /** Approved tasks that completed and graded but had no valid cost. */
  unpriced?: number[];
  ticked: boolean;
}

interface PreviewTask {
  key: string;
  runId: string;
  taskId: string;
  difficulty: ReleaseTask["difficulty"];
  sourcePr?: number;
  sourceUrl?: string;
  /** In the current release, new since it, or returning after an earlier release. */
  status: "released" | "new" | "returning";
  /** How many settings have a result on it, when enough do and none passed (`unsolvedTasks`). */
  unsolved?: number;
}

/** What the release dialog shows, and the fingerprint the release must match. */
export interface ReleasePreview {
  fingerprint: string;
  tasks: PreviewTask[];
  /** Tasks of the current release that are no longer approved; they always drop out. */
  removed: Pick<ReleaseTask, "key" | "runId" | "taskId" | "state" | "sourcePr">[];
  /** Approved tasks no listed setting has a result for. */
  unrun: number;
  settings: PreviewSetting[];
}

interface Evaluated {
  approved: string[];
  all: Candidate[];
}

function evaluate(inputs: ReleaseInputs): Evaluated {
  const approved = approvedKeys(inputs.tasks);
  // Every run is offered, the tasks as they are beside each saved harness and repo ablation. Each
  // of those is named by what it changes, and is not ticked until its publisher has released it.
  return {
    approved,
    all: candidates(resultsBySetting(inputs.runs, inputs.credentials), approved),
  };
}

export function previewRelease(inputs: ReleaseInputs): ReleasePreview {
  const { approved, all } = evaluate(inputs);
  const byKey = new Map(inputs.tasks.map((task) => [task.key, task]));
  const previous = new Set(inputs.previous?.tasks ?? []);
  const ticked = new Set(defaultTicks(all, approved, inputs.previous));
  const index = new Map(approved.map((key, position) => [key, position]));
  const covered = new Set(all.flatMap((entry) => [...entry.coverage]));
  const unsolved = unsolvedCandidates(all);
  return {
    fingerprint: fingerprintOf(inputs, all),
    tasks: approved.flatMap((key) => {
      const task = byKey.get(key);
      if (!task) return [];
      const tried = unsolved.get(key);
      return [
        {
          key,
          runId: task.runId,
          taskId: task.taskId,
          difficulty: task.difficulty,
          ...(task.sourcePr !== undefined ? { sourcePr: task.sourcePr } : {}),
          ...(task.sourceUrl ? { sourceUrl: task.sourceUrl } : {}),
          status: previous.has(key)
            ? ("released" as const)
            : inputs.everReleased.has(key)
              ? ("returning" as const)
              : ("new" as const),
          ...(tried !== undefined ? { unsolved: tried } : {}),
        },
      ];
    }),
    removed: [...previous]
      .filter((key) => !index.has(key))
      .sort()
      .map((key) => {
        const task = byKey.get(key);
        const [runId = "", taskId = ""] = task ? [task.runId, task.taskId] : JSON.parse(key);
        return {
          key,
          runId,
          taskId,
          state: task?.state ?? "deleted",
          ...(task?.sourcePr !== undefined ? { sourcePr: task.sourcePr } : {}),
        };
      }),
    unrun: approved.filter((key) => !covered.has(key)).length,
    settings: all.map((entry) => {
      const [attempted, errors, unpriced]: [number[], number[], number[]] = [[], [], []];
      for (const [task, attempt] of entry.latest.entries()) {
        const position = index.get(task);
        if (position === undefined) continue;
        attempted.push(position);
        if (entry.coverage.has(task)) continue;
        const kind = nonEligibleKind(attempt.trial);
        if (kind === "unpriced") unpriced.push(position);
        else if (kind === "error") errors.push(position);
      }
      const coverage = [...entry.coverage].flatMap((key) => {
        const position = index.get(key);
        return position === undefined ? [] : [position];
      });
      const label = entry.setting.condition
        ? `${entry.setting.label} (${entry.setting.condition.name})`
        : entry.setting.label;
      return {
        ...entry.setting,
        label,
        coverage,
        attempted,
        errors,
        unpriced,
        ticked: ticked.has(entry.setting.key),
      };
    }),
  };
}

/** Why a release cannot be written: nothing chosen, no shared task, or an unknown setting. */
export class ReleaseRefused extends Error {}

export interface BuiltRelease {
  /** The public part, before the route adds card metadata and the publisher's avatar. */
  payload: ReleasePayload;
  hash: string;
  /** Private: stored on the row, never served. */
  detail: Record<string, unknown> & PreviousRelease;
}

/**
 * Builds the release for the ticked settings. With `publishTasks`, selfbench.dev serves the
 * compiled task each one's evaluations ran (`detail.releasedTasks`); with `publishTrials` too,
 * each setting's trial on each (`detail.results`), which names the task, so never without it.
 * With `summaries`, the report's sections on the chosen settings (summariesFor).
 */
export function buildRelease(
  inputs: ReleaseInputs,
  chosenKeys: readonly string[],
  context: {
    repository: Pick<ReleaseRepository, "id" | "fullName">;
    publisher: ReleasePublisher;
    /** Explicit fixed task cohort (approved task keys); when omitted, intersects chosen settings. */
    tasks?: readonly string[];
    cohortMode?: "fixed" | "intersection";
    publishTasks?: boolean;
    publishTrials?: boolean;
    /** The latest Model Summaries report, to publish its sections on the chosen settings. */
    summaries?: ModelSummaryReport;
  },
): BuiltRelease {
  const { approved, all } = evaluate(inputs);
  const wanted = new Set(chosenKeys);
  const chosen = all.filter((entry) => wanted.has(entry.setting.key));
  if (chosen.length !== wanted.size)
    throw new ReleaseRefused("A selected setting no longer has results; refresh and try again.");
  if (chosen.length === 0) throw new ReleaseRefused("Select at least one setting to release.");
  const fixedCohort = context.tasks !== undefined;
  if (context.cohortMode === "fixed" && !fixedCohort)
    throw new ReleaseRefused("Fixed cohort mode requires an explicit task list.");
  if (context.cohortMode === "intersection" && fixedCohort)
    throw new ReleaseRefused("Intersection mode cannot specify an explicit task cohort.");
  let tasks: string[];
  if (fixedCohort) {
    const allowed = new Set(approved);
    tasks = [...new Set(context.tasks)].sort();
    if (tasks.length === 0) throw new ReleaseRefused("Select at least one task for the cohort.");
    if (tasks.some((key) => !allowed.has(key)))
      throw new ReleaseRefused("A selected task is no longer approved; refresh and try again.");
    if (!chosen.some((entry) => tasks.some((task) => entry.coverage.has(task))))
      throw new ReleaseRefused("The selected settings have no graded result in this cohort.");
  } else {
    tasks = taskSet(chosen, approved);
    if (tasks.length === 0)
      throw new ReleaseRefused("The selected settings have no approved task in common.");
  }
  const settings = scores(chosen, tasks, { strict: !fixedCohort });
  if (context.publishTasks) {
    const byKey = new Map(inputs.tasks.map((task) => [task.key, task]));
    if (tasks.some((key) => !byKey.get(key)?.bundleKey))
      throw new ReleaseRefused("A task has no compiled files to publish; refresh and try again.");
  }
  const modelSummaries = context.summaries && summariesFor(context.summaries, chosen);
  if (context.summaries && !modelSummaries)
    throw new ReleaseRefused(
      "The latest model summaries cover none of the selected settings. Summarize them on the Results page first.",
    );
  const cohortMode = fixedCohort ? ("fixed" as const) : context.cohortMode;
  const payload: ReleasePayload = {
    schemaVersion: RELEASE_SCHEMA_VERSION,
    repository: { id: context.repository.id, fullName: context.repository.fullName },
    publisher: { login: context.publisher.login, kind: context.publisher.kind },
    tasks: tasks.length,
    ...(cohortMode ? { cohortMode } : {}),
    settings,
    frontier: settings.filter((setting) => setting.onFrontier).map((setting) => setting.id),
    ...(context.publishTasks ? { tasksPublished: true as const } : {}),
    ...(context.publishTasks && context.publishTrials ? { trialsPublished: true as const } : {}),
    ...(modelSummaries ? { modelSummaries } : {}),
  };
  const results = resultsOf(chosen, tasks);
  const released = new Set(tasks);
  const taskList = [...inputs.tasks].sort((left, right) => left.key.localeCompare(right.key));
  const declined = declinedFor(all, wanted, tasks);
  // Covers the published numbers, which trial supplied each result, and the settings left out:
  // declining a setting is a decision the next release's defaults must see, so it is recorded.
  const hash = sha256(canonicalJson({ payload, results, declined }));
  return {
    payload,
    hash,
    detail: {
      tasks,
      settings: chosen.map((entry) => entry.setting.key),
      declined,
      releasedTasks: taskList.filter((task) => released.has(task.key)),
      allTasks: taskList,
      settingsDetail: Object.fromEntries(
        chosen.map((entry) => [entry.setting.key, detailOf(entry, tasks, inputs.credentials)]),
      ),
      results,
    },
  };
}
