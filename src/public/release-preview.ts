import type { EvaluationRun } from "../evaluation/types.js";
import { canonicalJson } from "../lib/hash.js";
import { fingerprintOf, resultsOf } from "./release-detail.js";
import type { GroupMember } from "./release-groups.js";
import { type CredentialFacts, resultsBySetting, type SettingResults } from "./release-results.js";
import {
  approvedKeys,
  type Candidate,
  candidates,
  currentKey,
  type ReleaseTask,
  scores,
  unsolvedCandidates,
} from "./release-rule.js";
import type { ReleasedResult } from "./release-trials.js";
import type { ReleaseModelSummaries, ReleasePayload, ReleaseSetting } from "./release-types.js";
import { dollars } from "./setting-table.js";
import { completeCoverage } from "./visible-results.js";

/** What is public now: the line's current release, as its row records it. */
export interface Published {
  releasedAt: string;
  settings: readonly ReleaseSetting[];
  /** The setting key behind each of `settings`, in the same order (`detail.settings`). */
  keys: readonly string[];
  /** Its task keys (`detail.tasks`). */
  tasks: readonly string[];
  releasedTasks: readonly ReleaseTask[];
  /** `detail.results` and `detail.settingsDetail`, by setting key. */
  results: Readonly<Record<string, Record<string, ReleasedResult>>>;
  settingsDetail: Readonly<Record<string, unknown>>;
  cohortMode?: ReleasePayload["cohortMode"];
  tasksPublished: boolean;
  trialsPublished: boolean;
  modelSummaries?: ReleaseModelSummaries;
  /** A group's members. */
  members?: readonly GroupMember[];
}

/** Everything the rule reads, gathered by the route. */
export interface ReleaseInputs {
  tasks: readonly ReleaseTask[];
  runs: readonly EvaluationRun[];
  credentials: ReadonlyMap<string, CredentialFacts>;
  published?: Published;
  /** Set when some of the published tasks' runs are out of reach, so none can be scored again. */
  publishedLost?: boolean;
  /** The line's head; part of the fingerprint, so a teammate's publish is noticed. */
  headId?: string;
  /** The line's current release; part of the fingerprint, so an unpublish is noticed too. */
  currentId?: string;
}

/**
 * Which tasks a publish scores settings on: the ones the public page is scored on now, or every
 * task approved today. A line with nothing public has only the second.
 */
export type CohortName = "published" | "current";

/** One configuration's score over a cohort. */
export interface Score {
  passed: number;
  tasks: number;
  accuracy: number;
  costPerTaskUsd: number;
  costedTasks: number;
  /** Tasks with a graded result; fewer than `tasks` counts the rest against its accuracy. */
  graded: number;
  /** Set when the public view omits this score. */
  hidden?: true;
}

/** One row of the publish table: a configuration that is public, has results, or both. */
export interface PreviewRow {
  key: string;
  label: string;
  harness: ReleaseSetting["harness"];
  reasoningLevel: ReleaseSetting["reasoningLevel"];
  /** The score stored with the release, even when hidden from the public view. */
  published?: Score;
  /** What the workspace's results give now; absent without a graded result on the cohort. */
  next?: Score;
  /** Public, and `next` differs: in its numbers or in which tasks it passed. */
  changed: boolean;
}

export interface PreviewCohort {
  tasks: number;
  rows: PreviewRow[];
  /** Its tasks enough settings ran and none passed (`unsolvedTasks`): check their tests. */
  unsolved: {
    key: string;
    runId: string;
    taskId: string;
    sourceUrl?: string;
    settings: number;
  }[];
}

/** What the publish table shows, and the fingerprint a publish must match. */
export interface ReleasePreview {
  fingerprint: string;
  published: {
    tasks: number;
    tasksPublished: boolean;
    trialsPublished: boolean;
    /** When the public Model Summaries were written; absent when none are public. */
    summarizedAt?: string;
  } | null;
  /** `published` when something is public; `current` when the approved tasks differ from it. */
  cohorts: Partial<Record<CohortName, PreviewCohort>>;
}

/**
 * The key of each public setting's row: its stored key as a key is written today, so results
 * since match it; kept as stored when two older settings would now share one.
 */
export function publishedRows(published: Published | undefined) {
  const rows = new Map<string, { setting: ReleaseSetting; stored: string }>();
  for (const [index, setting] of (published?.settings ?? []).entries()) {
    const stored = published?.keys[index] ?? setting.id;
    const key = currentKey(stored);
    rows.set(rows.has(key) ? stored : key, { setting, stored });
  }
  return rows;
}

const sameTasks = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && canonicalJson([...left].sort()) === canonicalJson(right);

/** The candidates over each cohort on offer. */
export function evaluate(inputs: ReleaseInputs) {
  // Every run is offered, the tasks as they are beside each saved harness and repo ablation,
  // each of those named by what it changes.
  const bySetting: Map<string, SettingResults> = resultsBySetting(inputs.runs, inputs.credentials);
  const approved = approvedKeys(inputs.tasks);
  const published = inputs.published ? [...inputs.published.tasks].sort() : undefined;
  const cohort = (tasks: string[]) => ({ tasks, all: candidates(bySetting, tasks) });
  return {
    ...(published
      ? { published: inputs.publishedLost ? { tasks: published, all: [] } : cohort(published) }
      : {}),
    ...(published && sameTasks(published, approved) ? {} : { current: cohort(approved) }),
    all: candidates(bySetting, [...new Set([...approved, ...(published ?? [])])]),
  };
}

const scoreOf = (setting: ReleaseSetting): Score => ({
  passed: setting.passed,
  tasks: setting.tasks,
  accuracy: setting.accuracy,
  costPerTaskUsd: setting.costPerTaskUsd,
  costedTasks: setting.costedTasks ?? setting.tasks,
  graded: setting.graded ?? setting.tasks,
  ...(!completeCoverage(setting) ? { hidden: true as const } : {}),
});

/** Whether the results give a public setting other numbers, or other tasks passed. */
function differs(
  now: ReleaseSetting,
  next: ReleaseSetting,
  before: Record<string, ReleasedResult> | undefined,
  after: Record<string, ReleasedResult> | undefined,
): boolean {
  if (now.passed !== next.passed || now.tasks !== next.tasks) return true;
  if (completeCoverage(now) !== completeCoverage(next)) return true;
  if ((now.graded ?? now.tasks) !== (next.graded ?? next.tasks)) return true;
  // As the site shows it, so a sum taken in another order is not a change.
  if (dollars(now.costPerTaskUsd) !== dollars(next.costPerTaskUsd)) return true;
  return Object.entries(before ?? {}).some(([task, result]) => after?.[task]?.pass !== result.pass);
}

/** A public setting's label once its results are gone, naming its saved harness or ablation. */
function publicLabel(setting: ReleaseSetting | undefined): string | undefined {
  const variant = [setting?.customHarness, setting?.ablation].filter(Boolean).join(" · ");
  return variant ? `${setting?.model.label} (${variant})` : setting?.model.label;
}

function previewCohort(
  inputs: ReleaseInputs,
  { tasks, all }: { tasks: string[]; all: Candidate[] },
): PreviewCohort {
  const published = publishedRows(inputs.published);
  const byKey = new Map(all.map((entry) => [entry.setting.key, entry]));
  const rows = [...new Set([...published.keys(), ...byKey.keys()])].map((key): PreviewRow => {
    const now = published.get(key);
    const entry = byKey.get(key);
    const next = entry ? scores([entry], tasks, { strict: false })[0] : undefined;
    const label = entry?.setting.condition
      ? `${entry.setting.label} (${entry.setting.condition.name})`
      : (entry?.setting.label ?? publicLabel(now?.setting) ?? key);
    const changed =
      !!now &&
      !!next &&
      differs(
        now.setting,
        next,
        inputs.published?.results[now.stored],
        entry ? resultsOf([entry], tasks)[key] : undefined,
      );
    return {
      key,
      label,
      harness: entry?.setting.harness ?? (now?.setting.harness as ReleaseSetting["harness"]),
      reasoningLevel:
        entry?.setting.reasoningLevel ??
        (now?.setting.reasoningLevel as ReleaseSetting["reasoningLevel"]),
      ...(now ? { published: scoreOf(now.setting) } : {}),
      ...(next ? { next: scoreOf(next) } : {}),
      changed,
    };
  });
  const tasksByKey = new Map(inputs.tasks.map((task) => [task.key, task]));
  const unsolved = unsolvedCandidates(all);
  return {
    tasks: tasks.length,
    rows: rows.sort(
      (left, right) => left.label.localeCompare(right.label) || left.key.localeCompare(right.key),
    ),
    unsolved: tasks.flatMap((key) => {
      const task = tasksByKey.get(key);
      const settings = unsolved.get(key);
      if (!task || settings === undefined) return [];
      return [
        {
          key,
          runId: task.runId,
          taskId: task.taskId,
          ...(task.sourceUrl ? { sourceUrl: task.sourceUrl } : {}),
          settings,
        },
      ];
    }),
  };
}

export function previewRelease(inputs: ReleaseInputs): ReleasePreview {
  const cohorts = evaluate(inputs);
  const { published } = inputs;
  return {
    fingerprint: fingerprintOf(inputs, cohorts.all),
    published: published
      ? {
          tasks: published.tasks.length,
          tasksPublished: published.tasksPublished,
          trialsPublished: published.trialsPublished,
          ...(published.modelSummaries
            ? { summarizedAt: published.modelSummaries.summarizedAt }
            : {}),
        }
      : null,
    cohorts: {
      ...(cohorts.published ? { published: previewCohort(inputs, cohorts.published) } : {}),
      ...(cohorts.current ? { current: previewCohort(inputs, cohorts.current) } : {}),
    },
  };
}
