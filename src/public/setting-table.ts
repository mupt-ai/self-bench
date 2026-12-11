import { knownCostLabel } from "../evaluation/cost/total.js";
import { harnessLabel as harnessDisplayLabel } from "../evaluation/models.js";
import { gateways, isGateway } from "../model-gateways/index.js";
import type { ReleaseSetting } from "./release-types.js";

/**
 * Single source of truth for the public settings table columns, ranking, and cell formatting,
 * shared by server-rendered HTML (`src/api/site-body.ts`) and the browser table (`ModelTable.tsx`)
 * so SSR-lite and the interactive UI cannot drift.
 */

export function dollars(value: number): string {
  if (value === 0) return "$0";
  return `$${value.toFixed(value < 0.1 ? 3 : 2)}`;
}

export function percent(value: number): string {
  return `${value.toFixed(value % 1 === 0 ? 0 : 1)}%`;
}

/** Minutes as a tick or table cell: "45 min", "2 h", "1.5 h". */
export function minutesTick(minutes: number): string {
  if (minutes < 60) return `${Math.round(minutes)} min`;
  return `${Number((minutes / 60).toFixed(1))} h`;
}

export function harnessLabel(setting: Pick<ReleaseSetting, "harness">): string {
  return harnessDisplayLabel(setting.harness);
}

export function reasoningLabel(setting: Pick<ReleaseSetting, "reasoningLevel">): string {
  const level = setting.reasoningLevel;
  return level === "xhigh" ? "X-High" : level.charAt(0).toUpperCase() + level.slice(1);
}

function accessLabel(setting: Pick<ReleaseSetting, "custom" | "signIn" | "provider">): string {
  if (!setting.signIn) return "Multiple Routes";
  if (setting.custom) return "Custom Endpoint";
  if (setting.signIn === "codex-login") return "ChatGPT Sign-In";
  if (setting.signIn === "claude-login") return "Claude Sign-In";
  if (setting.signIn === "muse-login") return "Meta Sign-In";
  return isGateway(setting.provider) ? gateways[setting.provider].label : "API Key";
}

/**
 * Display name for a setting. Appends saved-harness / repo-ablation tags, and disambiguates
 * duplicate model labels within one release by access route, harness, or endpoint number.
 */
export function settingLabel(setting: ReleaseSetting, all: readonly ReleaseSetting[]): string {
  const parts = [setting.customHarness, setting.ablation].filter(Boolean);
  const named = (label: string) => (parts.length ? [label, ...parts].join(" · ") : label);
  const twins = all.filter(
    (other) =>
      other.model.label === setting.model.label &&
      other.customHarness === setting.customHarness &&
      other.ablation === setting.ablation,
  );
  if (twins.length < 2) return named(setting.model.label);
  const visible = (entry: ReleaseSetting) =>
    [accessLabel(entry), harnessLabel(entry), reasoningLabel(entry)].join("|");
  const differs = (pick: (entry: ReleaseSetting) => string) =>
    new Set(twins.map(pick)).size > 1 ? pick(setting) : undefined;
  const extra = [differs(accessLabel), differs(harnessLabel)].filter(Boolean);
  const same = twins.filter((other) => other.custom && visible(other) === visible(setting));
  if (setting.custom && same.length > 1) {
    const number = /\|#(\d{1,3})$/.exec(setting.id)?.[1] ?? String(same.indexOf(setting) + 1);
    extra.push(`Endpoint ${number}`);
  }
  return named(extra.length ? `${setting.model.label} (${extra.join(", ")})` : setting.model.label);
}

/** Most accurate first, then cheapest, then id: the default table and summary order. */
export function rankSettings<T extends Pick<ReleaseSetting, "id" | "accuracy" | "costPerTaskUsd">>(
  settings: readonly T[],
): T[] {
  return [...settings].sort(
    (left, right) =>
      right.accuracy - left.accuracy ||
      left.costPerTaskUsd - right.costPerTaskUsd ||
      left.id.localeCompare(right.id),
  );
}

/**
 * Concise cohort breakdown for partial or non-clean settings (e.g. `"30/40 graded · 2 errors"`),
 * or `undefined` when every cohort task was graded cleanly.
 */
export function cohortBreakdown(
  setting: Pick<ReleaseSetting, "tasks" | "attempted" | "graded" | "errors" | "unpriced">,
): string | undefined {
  const graded = setting.graded ?? setting.tasks;
  const errors = setting.errors ?? 0;
  const unpriced = setting.unpriced ?? 0;
  if (graded >= setting.tasks && errors === 0 && unpriced === 0) return undefined;
  const parts = [`${graded}/${setting.tasks} graded`];
  if (
    setting.attempted !== undefined &&
    setting.attempted > graded &&
    errors === 0 &&
    unpriced === 0
  )
    parts.push(`${setting.attempted} attempted`);
  if (errors > 0) parts.push(`${errors} ${errors === 1 ? "error" : "errors"}`);
  if (unpriced > 0) parts.push(`${unpriced} unpriced`);
  return parts.join(" · ");
}

export type SettingsTableColumnId =
  | "model"
  | "harness"
  | "reasoning"
  | "accuracy"
  | "cost"
  | "time";

export interface SettingsTableColumn {
  readonly id: SettingsTableColumnId;
  readonly header: string;
  text(setting: ReleaseSetting, all: readonly ReleaseSetting[]): string;
}

/** Canonical settings table columns shared by `site-body.ts` (SSR) and `ModelTable.tsx` (client). */
export const SETTINGS_TABLE_COLUMNS: readonly SettingsTableColumn[] = [
  {
    id: "model",
    header: "Model",
    text: (setting, all) => {
      const label = settingLabel(setting, all);
      return setting.onFrontier ? `${label} (frontier)` : label;
    },
  },
  { id: "harness", header: "Harness", text: harnessLabel },
  { id: "reasoning", header: "Reasoning", text: reasoningLabel },
  {
    id: "accuracy",
    header: "Accuracy",
    text: (setting) => {
      const breakdown = cohortBreakdown(setting);
      return breakdown ? `${percent(setting.accuracy)} (${breakdown})` : percent(setting.accuracy);
    },
  },
  {
    id: "cost",
    header: "Cost / Task",
    text: (setting) => knownCostLabel(setting.costPerTaskUsd, dollars, setting.costedTasks),
  },
  {
    id: "time",
    header: "Time / Task",
    text: (setting) =>
      setting.minutesPerTask === undefined ? "—" : minutesTick(setting.minutesPerTask),
  },
];
