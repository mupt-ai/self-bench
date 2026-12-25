import { frontierOf } from "./frontier.js";
import type { PublishedGroup } from "./release-groups.js";
import type { ReleasePublished, ReleaseSetting } from "./release-types.js";

/** Missing coverage fields on older releases mean every task had a graded result. */
export function completeCoverage({
  tasks,
  attempted = tasks,
  graded = tasks,
  errors = 0,
  unpriced = 0,
}: Pick<ReleaseSetting, "tasks" | "attempted" | "graded" | "errors" | "unpriced">): boolean {
  return tasks > 0 && attempted === tasks && graded === tasks && errors === 0 && unpriced === 0;
}

export const NO_COMPLETE_SETTINGS = "No settings have a complete set of graded results.";

type Results = ReleasePublished & {
  tasks: number;
  settings: ReleaseSetting[];
  frontier: string[];
};

/** Public view of an immutable release. Keep the cohort and scores; omit whole settings. */
export function visibleResults<T extends Results>(release: T): T {
  const settings = release.settings.filter(completeCoverage);
  if (settings.length === release.settings.length && settings.length > 0) return release;
  const ids = new Set(settings.map(({ id }) => id));
  const frontier = frontierOf(
    settings.filter((row) => (row.costedTasks ?? 1) > 0 && !row.ablation && !row.customHarness),
  );
  const { trialsPublished, modelSummaries, ...rest } = release;
  const summaries =
    modelSummaries &&
    Object.fromEntries(Object.entries(modelSummaries.settings).filter(([id]) => ids.has(id)));
  return {
    ...rest,
    settings: settings.map((row) => ({ ...row, onFrontier: frontier.has(row.id) })),
    frontier: [...frontier],
    ...(settings.length > 0 && trialsPublished ? { trialsPublished } : {}),
    // The overview can compare omitted settings. Retain only summaries tied to visible rows.
    ...(modelSummaries && summaries && Object.keys(summaries).length > 0
      ? { modelSummaries: { ...modelSummaries, overview: "", settings: summaries } }
      : {}),
  } as T;
}

/** Member rankings must use the same eligible settings as the group's ranking. */
export function visibleGroup(group: PublishedGroup): PublishedGroup {
  const visible = visibleResults(group);
  if (visible === group) return group;
  const ids = new Set(visible.settings.map(({ id }) => id));
  return {
    ...visible,
    members: visible.members.map((member) => ({
      ...member,
      scores: Object.fromEntries(Object.entries(member.scores).filter(([id]) => ids.has(id))),
    })),
  };
}
