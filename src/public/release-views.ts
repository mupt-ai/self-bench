import { currentOf, headOf, type LinePayload, type ReleaseRow } from "../db/releases.js";
import type { ModelSummaryReport } from "../evaluation/summaries/model-summary.js";
import type { ReleasePreview } from "./release-preview.js";

/** A release row as the publish page names it; private detail stays on the server. */
export interface ReleaseSummary {
  id: string;
  releasedAt: string;
  releasedBy: string;
  fullName: string;
  publisher: string;
  tasks: number;
  settings: number;
}

/** A line's publish page: what is public, what the results give now, and where the page is. */
export interface ReleaseView {
  preview: ReleasePreview;
  /** The latest Model Summaries report a publish could use: the settings it covers, by key. */
  summaries?: { configurations: string[]; model: string; summarizedAt: string };
  head: ReleaseSummary | null;
  current: ReleaseSummary | null;
  /** Null when no results site is set up. */
  resultsSiteUrl: string | null;
}

export function summaryOf(row: ReleaseRow<LinePayload>): ReleaseSummary {
  return {
    id: row.id,
    releasedAt: row.releasedAt,
    releasedBy: row.releasedByLogin,
    fullName: row.fullName,
    publisher: row.publisherLogin,
    tasks: row.payload.tasks,
    settings: row.payload.settings.length,
  };
}

/** A preview with the head and current release the page shows beside it. */
export function viewOf(
  rows: readonly ReleaseRow<LinePayload>[],
  preview: ReleasePreview,
  resultsSiteUrl: string | null,
  report?: ModelSummaryReport,
): ReleaseView {
  const head = headOf(rows);
  const current = currentOf(rows);
  return {
    preview,
    ...(report
      ? {
          summaries: {
            configurations: report.summaries.map((summary) => summary.configuration),
            model: report.model,
            summarizedAt: report.summarizedAt,
          },
        }
      : {}),
    head: head ? summaryOf(head) : null,
    current: current ? summaryOf(current) : null,
    resultsSiteUrl,
  };
}
