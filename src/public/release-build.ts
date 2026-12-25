import type { ModelSummaryReport } from "../evaluation/summaries/model-summary.js";
import { canonicalJson, sha256 } from "../lib/hash.js";
import { frontierOf } from "./frontier.js";
import { detailOf, resultsOf } from "./release-detail.js";
import {
  type CohortName,
  evaluate,
  type Published,
  publishedRows,
  type ReleaseInputs,
} from "./release-preview.js";
import { type ReleaseTask, scores } from "./release-rule.js";
import { summariesOf } from "./release-summaries.js";
import type { ReleasedResult } from "./release-trials.js";
import {
  RELEASE_SCHEMA_VERSION,
  type ReleasePayload,
  type ReleasePublisher,
  type ReleaseRepository,
  type ReleaseSetting,
} from "./release-types.js";

/** Why a release cannot be written: nothing chosen, or a choice no result backs. */
export class ReleaseRefused extends Error {}

export interface BuiltRelease {
  /** The public part, before the route adds card metadata and the publisher's avatar. */
  payload: ReleasePayload;
  /** Private: stored on the row, never served. */
  detail: Record<string, unknown> & {
    tasks: string[];
    settings: string[];
    releasedTasks: ReleaseTask[];
    results: Record<string, Record<string, ReleasedResult>>;
  };
}

/** What a publish asks for. Whatever it leaves out stays as the public has it. */
export interface ReleaseChoice {
  /** Row keys to be public; those public now when omitted. */
  settings?: readonly string[];
  /** Public rows to give their new score; the rest keep the one they have. */
  update?: readonly string[];
  /** Which tasks to score on. `current` gives every row its new score. */
  tasks?: CohortName;
  publishTasks?: boolean;
  /** Each setting's result and transcript on each task; only ever with the tasks. */
  publishTrials?: boolean;
  publishSummaries?: boolean;
  /** Replace the public summaries with the latest report's. */
  updateSummaries?: boolean;
}

/**
 * Builds the release the public page should show: the chosen rows, each public one with the
 * score it has unless `update` names it, all scored on one set of tasks. With `publishTasks`,
 * selfbench.dev serves the compiled task each evaluation ran (`detail.releasedTasks`); with
 * `publishTrials` too, each setting's trial on each (`detail.results`), which names the task.
 */
export function buildRelease(
  inputs: ReleaseInputs,
  choice: ReleaseChoice,
  context: {
    repository: Pick<ReleaseRepository, "id" | "fullName">;
    publisher: ReleasePublisher;
    /** The latest Model Summaries report. */
    summaries?: ModelSummaryReport;
  },
): BuiltRelease {
  const { published } = inputs;
  const cohorts = evaluate(inputs);
  const name = choice.tasks ?? (published ? "published" : "current");
  // With nothing else to move to, the approved tasks are the published ones.
  const cohort = cohorts[name] ?? cohorts.published ?? cohorts.current;
  if (!cohort) throw new ReleaseRefused("There are no tasks to publish.");
  const keeps = name === "published" && !!published;
  const rows = publishedRows(published);
  const byKey = new Map(cohort.all.map((entry) => [entry.setting.key, entry]));
  const wanted = [...new Set(choice.settings ?? rows.keys())];
  if (wanted.length === 0) throw new ReleaseRefused("Select at least one setting to publish.");
  const update = new Set(choice.update);
  if ([...update].some((key) => !wanted.includes(key)))
    throw new ReleaseRefused("Only a selected setting can be updated.");
  const chosen = wanted.map((key) => {
    const now = rows.get(key);
    const kept = keeps && !!now && !update.has(key);
    const entry = kept ? undefined : byKey.get(key);
    if (!kept && !entry)
      throw new ReleaseRefused("A selected setting no longer has results; refresh and try again.");
    return { key, now, entry };
  });
  const tasks = cohort.tasks;
  if (tasks.length === 0) throw new ReleaseRefused("There are no approved tasks to publish.");

  const publishTasks = choice.publishTasks ?? published?.tasksPublished ?? false;
  const publishTrials =
    publishTasks && (choice.publishTrials ?? published?.trialsPublished ?? false);
  const source = new Map(
    [...inputs.tasks, ...(keeps ? published.releasedTasks : [])].map((task) => [task.key, task]),
  );
  const releasedTasks = tasks.flatMap((key) => source.get(key) ?? []);
  if (publishTasks && tasks.some((key) => !source.get(key)?.bundleKey))
    throw new ReleaseRefused("A task has no compiled files to publish; refresh and try again.");

  const fresh = chosen.flatMap(({ entry }) => entry ?? []);
  const scored = new Map(
    scores(fresh, tasks, { strict: false }).map((setting) => [setting.id, setting]),
  );
  const listed = chosen
    .map(({ key, now, entry }) => ({
      key,
      stored: entry ? key : (now?.stored ?? key),
      publicId: now?.setting.id,
      entry,
      setting: entry ? (scored.get(entry.setting.id) as ReleaseSetting) : now?.setting,
    }))
    .map((row) => ({ ...row, setting: row.setting as ReleaseSetting }))
    .sort((left, right) => left.setting.id.localeCompare(right.setting.id));
  // Only the tasks as they are, under each harness as it ships: a repo ablation ran other tasks
  // and a saved harness is a variant, so neither may displace a model, nor become a headline.
  const frontier = frontierOf(
    listed
      .map((row) => row.setting)
      .filter(
        (setting) => (setting.costedTasks ?? 1) > 0 && !setting.ablation && !setting.customHarness,
      ),
  );
  const settings = listed.map(({ setting }) => ({
    ...setting,
    onFrontier: frontier.has(setting.id),
  }));

  const wantsSummaries = choice.publishSummaries ?? !!published?.modelSummaries;
  const modelSummaries = wantsSummaries
    ? summariesOf(
        choice.updateSummaries ? undefined : published?.modelSummaries,
        context.summaries,
        listed.map(({ key, publicId, setting }) => ({
          key,
          id: setting.id,
          ...(publicId ? { publicId } : {}),
        })),
      )
    : undefined;
  // Taking the last summarized setting off the page takes its summaries along.
  const kept = published?.modelSummaries && !choice.updateSummaries;
  if (choice.publishSummaries && !modelSummaries && !kept)
    throw new ReleaseRefused(
      context.summaries
        ? "The latest model summaries cover none of the selected settings. Summarize them on the Results page first."
        : "There are no model summaries to publish. Summarize models on the Results page first.",
    );

  // Kept rows alone on the published tasks are scored as they were; anything scored now is
  // over the whole cohort.
  const cohortMode = keeps && fresh.length === 0 ? published.cohortMode : ("fixed" as const);
  const payload: ReleasePayload = {
    schemaVersion: RELEASE_SCHEMA_VERSION,
    repository: { id: context.repository.id, fullName: context.repository.fullName },
    publisher: { login: context.publisher.login, kind: context.publisher.kind },
    tasks: tasks.length,
    ...(cohortMode ? { cohortMode } : {}),
    settings,
    frontier: settings.filter((setting) => setting.onFrontier).map((setting) => setting.id),
    ...(publishTasks ? { tasksPublished: true as const } : {}),
    ...(publishTrials ? { trialsPublished: true as const } : {}),
    ...(modelSummaries ? { modelSummaries } : {}),
  };
  const computed = resultsOf(fresh, tasks);
  return {
    payload,
    detail: {
      tasks,
      settings: listed.map((row) => row.stored),
      releasedTasks,
      allTasks: [...inputs.tasks].sort((left, right) => left.key.localeCompare(right.key)),
      settingsDetail: Object.fromEntries(
        listed.map(({ stored, entry }) => [
          stored,
          entry
            ? detailOf(entry, tasks, inputs.credentials)
            : (published?.settingsDetail[stored] ?? {}),
        ]),
      ),
      results: Object.fromEntries(
        listed.map(({ stored, entry }) => [
          stored,
          (entry ? computed[stored] : keptResults(published, stored)) ?? {},
        ]),
      ),
    },
  };
}

/** A public setting's results, each one from before `gradedAt` marked with when it was counted. */
const keptResults = (published: Published | undefined, stored: string) =>
  Object.fromEntries(
    Object.entries(published?.results[stored] ?? {}).map(([task, result]) => [
      task,
      result.gradedAt === undefined && published
        ? { countedAt: published.releasedAt, ...result }
        : result,
    ]),
  );

/** Covers the published numbers and which trial supplied each result: equal writes no row. */
const editedLimits = (tasks: readonly ReleaseTask[]) =>
  tasks.flatMap(({ key, limits = {} }) => (Object.keys(limits).length > 0 ? [[key, limits]] : []));

export const releaseHash = ({ payload, detail }: BuiltRelease) =>
  sha256(
    canonicalJson({
      payload,
      // Published tasks show the limits they had, so an edited one is a change to publish.
      ...(payload.tasksPublished ? { limits: editedLimits(detail.releasedTasks) } : {}),
      results: Object.fromEntries(
        Object.entries(detail.results).map(([setting, byTask]) => [
          setting,
          // Where a grading is stored follows from the result; it is written after this.
          Object.entries(byTask).map(([task, { graded: _, ...result }]) => [task, result]),
        ]),
      ),
    }),
  );
