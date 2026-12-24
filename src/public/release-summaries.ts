import type { ModelSummaryReport } from "../evaluation/summaries/model-summary.js";
import type { ReleaseModelSummaries } from "./release-types.js";

/**
 * The report's sections on the chosen settings, by setting id, and its overview when every
 * setting it compared is chosen; undefined when it covers none of them.
 */
function summariesFor(
  report: ModelSummaryReport,
  chosen: readonly { key: string; id: string }[],
): ReleaseModelSummaries | undefined {
  const idOf = new Map(chosen.map(({ key, id }) => [key, id]));
  const settings = Object.fromEntries(
    report.summaries.flatMap((summary) => {
      const id = idOf.get(summary.configuration);
      return id ? [[id, summary.text]] : [];
    }),
  );
  if (!Object.keys(settings).length) return undefined;
  const compared = report.compared ?? report.summaries.map((summary) => summary.configuration);
  const whole = compared.every((configuration) => idOf.has(configuration));
  return {
    ...(whole && report.overview ? { overview: report.overview } : {}),
    settings,
    model: report.model,
    summarizedAt: report.summarizedAt,
  };
}

/**
 * The release's Model Summaries: the `published` sections of the settings still public, or else
 * the latest report's. The two never mix, since a release names one model and date for them all.
 */
export function summariesOf(
  published: ReleaseModelSummaries | undefined,
  report: ModelSummaryReport | undefined,
  chosen: readonly { key: string; id: string; publicId?: string }[],
): ReleaseModelSummaries | undefined {
  if (!published) return report && summariesFor(report, chosen);
  const { overview, ...rest } = published;
  const settings = Object.fromEntries(
    chosen.flatMap(({ id, publicId }) => {
      const text = publicId && published.settings[publicId];
      return text ? [[id, text]] : [];
    }),
  );
  const count = Object.keys(settings).length;
  if (!count) return undefined;
  // The overview names the settings it compared, so it goes with the first of them to go.
  const whole = count === Object.keys(published.settings).length;
  return { ...rest, settings, ...(whole && overview ? { overview } : {}) };
}
