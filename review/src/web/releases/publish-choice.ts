import type { CohortName, PreviewRow } from "../../../../src/public/release-preview";
import type { ReleaseView } from "./api";
import { PUBLISH_DEFAULTS, type Publish } from "./PublishOptions";

/** What the publisher has chosen on the page; `initialChoice` changes nothing public. */
export interface Choice {
  cohort: CohortName;
  /** Rows to be public. */
  ticked: ReadonlySet<string>;
  /** Public rows to give their new score. */
  update: ReadonlySet<string>;
  publish: Publish;
  updateSummaries: boolean;
}

export function initialChoice({ preview }: ReleaseView): Choice {
  const { published } = preview;
  const cohort: CohortName = preview.cohorts.published ? "published" : "current";
  return {
    cohort,
    ticked: new Set(
      preview.cohorts[cohort]?.rows.flatMap((row) => (row.published ? [row.key] : [])),
    ),
    update: new Set(),
    publish: published
      ? {
          tasks: published.tasksPublished,
          trials: published.trialsPublished,
          summaries: published.summarizedAt !== undefined,
        }
      : PUBLISH_DEFAULTS,
    updateSummaries: false,
  };
}

/** The choice kept across a refreshed preview: whatever of it the preview still offers. */
export function keptChoice(choice: Choice, view: ReleaseView): Choice {
  const cohort = view.preview.cohorts[choice.cohort] ? choice.cohort : initialChoice(view).cohort;
  const keys = new Set(view.preview.cohorts[cohort]?.rows.map((row) => row.key));
  const still = (chosen: ReadonlySet<string>) =>
    new Set([...chosen].filter((key) => keys.has(key)));
  return { ...choice, cohort, ticked: still(choice.ticked), update: still(choice.update) };
}

/** Whether the public page would show this row's new score. */
export const takesNew = (choice: Choice, row: PreviewRow) =>
  choice.ticked.has(row.key) &&
  (choice.cohort === "current" || !row.published || choice.update.has(row.key));

/** A ticked row with no score to publish: scoring on the current tasks, and none graded. */
export const missing = (choice: Choice, row: PreviewRow) => takesNew(choice, row) && !row.next;

/** What publishing would do to the public rows. */
export function changes(choice: Choice, rows: readonly PreviewRow[]) {
  const count = (of: (row: PreviewRow) => boolean) => rows.filter(of).length;
  return {
    added: count((row) => !row.published && choice.ticked.has(row.key)),
    removed: count((row) => !!row.published && !choice.ticked.has(row.key)),
    updated: count((row) => !!row.published && row.changed && takesNew(choice, row)),
  };
}
