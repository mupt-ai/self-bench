import type { ParetoPlotProps, ParetoPoint } from "@mupt-ai/dari-pareto";
import { percent } from "../../../src/public/setting-table";
import {
  CUSTOM_VENDOR,
  type ModelSource,
  vendorColor,
  vendorName,
} from "../../../src/public/vendors";
import type { PickRole, PublicPublisher } from "./results-contract";

// Shared formatting & vendor tables live in `src/public/` so SSR (`site-body.ts`), link cards,
// and the browser UI never drift.
export {
  dollars,
  harnessLabel,
  percent,
  reasoningLabel,
  settingLabel,
} from "../../../src/public/setting-table";
export { vendorColor, vendorName } from "../../../src/public/vendors";

/** Display names for workspace logins whose GitHub name differs from the product name. */
const PUBLISHER_NAMES: Record<string, string> = { "mupt-ai": "dari.dev" };

export function publisherName(publisher: Pick<PublicPublisher, "login">): string {
  return PUBLISHER_NAMES[publisher.login.toLowerCase()] ?? publisher.login;
}

/** GitHub descriptions often carry emoji shortcodes such as ":hedgehog:"; drop them. */
export function cleanDescription(text: string): string {
  return text.replace(/:[a-z0-9_+-]+:\s*/g, "").trim();
}

/** A wall-clock duration in minutes, as a trial's: "<1 min", "12 min", "2 h 5 min". */
export function minutesText(minutes: number): string {
  if (minutes < 1) return "<1 min";
  const whole = Math.round(minutes);
  if (whole < 120) return `${whole} min`;
  return `${Math.floor(whole / 60)} h ${whole % 60} min`;
}

/**
 * An accuracy axis tick. The results charts leave headroom above 100% so the top points and
 * their labels clear the edge; a tick up there, such as 102.5% when every setting scored 100%,
 * is left unlabelled.
 */
export function accuracyTick(value: number): string {
  return value > 100 ? "" : percent(value);
}

/** A count as a star or card shows it: 950, 9.5k, 95k, 1.3M. The link preview images match. */
export function compactNumber(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  return value >= 1000 ? `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1)}k` : String(value);
}

export function ago(iso: string, now = Date.now()): string {
  const days = Math.floor((now - new Date(iso).getTime()) / 86_400_000);
  if (Number.isNaN(days)) return "";
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 31) return `${days} days ago`;
  return iso.slice(0, 10);
}

const ROLE_LABELS: Record<PickRole, string> = {
  cheapest: "Cheapest",
  mostAccurate: "Most Accurate",
};

/**
 * What a pick is called on a card. A setting that is both the cheapest and the most accurate, as
 * the only one on its frontier is, is called Most Accurate: both would not fit its column, and
 * being the cheapest of one says nothing.
 */
export function pickLabel(roles: readonly PickRole[]): string {
  return ROLE_LABELS[roles.includes("mostAccurate") ? "mostAccurate" : "cheapest"];
}

/**
 * The look of both results charts, the repository page's and the app's, after the dari.dev
 * benchmark charts: the frontier a solid line named along its length, Manrope names and DM Mono
 * numbers, and a point's name and values shown only while it is pointed at, beside it. Points
 * keep their vendor colors. Colors come from the theme, so they follow light and dark.
 */
export const CHART_LOOK = {
  className: [
    "[--pareto-background:var(--card)]",
    "[--pareto-tooltip-background:var(--card)]",
    "[--pareto-foreground:var(--foreground)]",
    "[--pareto-muted:var(--muted-fg)]",
    "[--pareto-grid:var(--border)]",
    "[--pareto-point:var(--faint)]",
    "[--pareto-frontier:var(--foreground)]",
    "[--pareto-frontier-line:var(--chart-frontier)]",
    "[--pareto-frontier-dash:none]",
    "[--pareto-frontier-width:2px]",
    "[--pareto-font-family:var(--chart-mono)]",
    "[--pareto-label-font-family:var(--chart-sans)]",
  ].join(" "),
  showPointLabels: "none",
  showTooltip: true,
  tooltipStyle: "label",
  frontierLabel: "PARETO FRONTIER",
} satisfies Partial<ParetoPlotProps>;

/**
 * The vendor chips of both results charts, the repository page's and the app's, so the two
 * never disagree: vendors with the most points first, left to right, and custom models last,
 * as one chip that opens to a chip per model, each in the next custom model color.
 */
export const VENDOR_CHIPS = {
  showGroups: true,
  groupOrder: { rest: "count", last: [CUSTOM_VENDOR] },
  palette: ["var(--custom-model-1)", "var(--custom-model-2)"],
} satisfies Pick<ParetoPlotProps, "showGroups" | "groupOrder" | "palette">;

/** A point's vendor color and chip, and for a custom model, the model's own chip in Custom. */
export function vendorPoint(
  source: ModelSource,
  customModel: string | undefined,
): Pick<ParetoPoint, "color" | "group" | "subgroup"> {
  return { color: vendorColor(source), group: vendorName(source), subgroup: customModel };
}
