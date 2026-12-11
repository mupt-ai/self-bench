import type { ReleasePreview } from "./api";

/**
 * How a release picks its task cohort:
 * - `"all"`: Fixed cohort of all approved tasks.
 * - `"current"`: Fixed cohort of the current release's remaining approved tasks.
 * - `"intersection"`: Exploratory intersection of tasks every ticked setting graded.
 */
export type CohortChoice = "all" | "current" | "intersection";

/**
 * What the ticked settings would release, recomputed in the browser from the coverage the
 * server returned. The server recomputes everything again on Release.
 */
export interface Selection {
  settings: number;
  mode: "fixed" | "intersection";
  /** Indexes into the preview's tasks. */
  tasks: number[];
  /** Number of ticked settings with partial graded coverage in `tasks`. */
  partialSettings: number;
  /** True when at least one ticked setting has a graded result in `tasks`. */
  hasGraded: boolean;
  added: { new: number; returning: number };
  /** Tasks of the current release left out: removed from the dataset, or excluded from the cohort. */
  droppedFromCurrent: number;
  /** Indexes of the chosen tasks no setting passed, though enough ran them: check their tests. */
  unsolved: number[];
}

export function defaultCohort(preview: ReleasePreview): CohortChoice {
  return preview.tasks.some((task) => task.status === "released") ? "current" : "all";
}

export function cohortIndexes(
  preview: ReleasePreview,
  cohort: CohortChoice,
  selection: Selection | undefined,
): Set<number> {
  if (cohort === "current")
    return new Set(
      preview.tasks.flatMap((task, index) => (task.status === "released" ? [index] : [])),
    );
  if (cohort === "intersection") return new Set(selection?.tasks ?? []);
  return new Set(preview.tasks.map((_, index) => index));
}

export function cohortCounts(
  setting: ReleasePreview["settings"][number],
  cohort: ReadonlySet<number>,
): { graded: number; attempted: number; errors: number; unpriced: number } {
  const count = (indexes: readonly number[] | undefined) =>
    (indexes ?? []).filter((index) => cohort.has(index)).length;
  const graded = count(setting.coverage);
  return {
    graded,
    attempted: setting.attempted ? count(setting.attempted) : graded,
    errors: count(setting.errors),
    unpriced: count(setting.unpriced),
  };
}

export function coverageNoteOf(counts: { errors: number; unpriced: number }): string | undefined {
  const parts = [
    counts.errors > 0 ? `${counts.errors} err` : "",
    counts.unpriced > 0 ? `${counts.unpriced} unpriced` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : undefined;
}

export function selectionOf(
  preview: ReleasePreview,
  ticked: ReadonlySet<string>,
  cohort: CohortChoice = "intersection",
): Selection {
  const chosen = preview.settings.filter((setting) => ticked.has(setting.key));
  const coverage = new Map(
    preview.settings.map((setting) => [setting.key, new Set(setting.coverage)]),
  );
  const mode = cohort === "intersection" ? "intersection" : "fixed";
  const tasks =
    chosen.length === 0
      ? []
      : cohort === "all"
        ? preview.tasks.map((_, index) => index)
        : cohort === "current"
          ? preview.tasks.flatMap((task, index) => (task.status === "released" ? [index] : []))
          : preview.tasks.flatMap((_, index) =>
              chosen.every((setting) => coverage.get(setting.key)?.has(index)) ? [index] : [],
            );
  const cohortSet = new Set(tasks);
  const gradedPerSetting = chosen.map(
    (setting) => setting.coverage.filter((index) => cohortSet.has(index)).length,
  );
  const released = tasks.map((index) => preview.tasks[index]);
  const keptFromCurrent = released.filter((task) => task?.status === "released").length;
  const inCurrent = preview.tasks.filter((task) => task.status === "released").length;
  return {
    settings: chosen.length,
    mode,
    tasks,
    partialSettings: gradedPerSetting.filter((count) => count < tasks.length).length,
    hasGraded: gradedPerSetting.some((count) => count > 0),
    added: {
      new: released.filter((task) => task?.status === "new").length,
      returning: released.filter((task) => task?.status === "returning").length,
    },
    droppedFromCurrent: preview.removed.length + (inCurrent - keptFromCurrent),
    unsolved: tasks.filter((index) => preview.tasks[index]?.unsolved !== undefined),
  };
}
