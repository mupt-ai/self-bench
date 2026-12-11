import { z } from "zod";
import {
  type EncryptedRecordStore,
  orgRecords,
  RecordStoreError,
} from "../db/encrypted-records.js";
import type { GatewayUsage } from "./platform.js";
import type { TrialKey } from "./trial-key.js";
import type { SpendTotals } from "./usage-store.js";

/** Maximum configurable USD cap for a trial, run, or organization month. */
export const spendCapUsdSchema = z.number().positive().finite().max(1_000_000);

const ORG_SPEND_CAP_PATH = "gateway-spend-cap";

interface OrgSpendCapRecord {
  readonly monthlyUsd: number;
}

interface EnvSpendCaps {
  readonly trialUsd?: number;
  readonly runUsd?: number;
  readonly orgMonthlyUsd?: number;
}

function parseEnvUsd(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  const checked = spendCapUsdSchema.safeParse(parsed);
  if (!checked.success) throw new Error(`${name} must be a positive USD number`);
  return checked.data;
}

/** Deployment-wide hard spend ceilings from environment variables. */
function envSpendCaps(env: NodeJS.ProcessEnv = process.env): EnvSpendCaps {
  const trialUsd = parseEnvUsd(env, "SELFBENCH_MAX_TRIAL_COST_USD");
  const runUsd = parseEnvUsd(env, "SELFBENCH_MAX_RUN_COST_USD");
  const orgMonthlyUsd = parseEnvUsd(env, "SELFBENCH_MAX_ORG_MONTHLY_COST_USD");
  return {
    ...(trialUsd !== undefined ? { trialUsd } : {}),
    ...(runUsd !== undefined ? { runUsd } : {}),
    ...(orgMonthlyUsd !== undefined ? { orgMonthlyUsd } : {}),
  };
}

/** Reads an organization's saved monthly gateway spend cap in USD, if configured. */
export async function readOrgSpendCap(
  records: EncryptedRecordStore,
  orgId: number,
): Promise<number | undefined> {
  const saved = await orgRecords(records, orgId).read<OrgSpendCapRecord>(ORG_SPEND_CAP_PATH);
  const parsed = spendCapUsdSchema.safeParse(saved?.value?.monthlyUsd);
  return parsed.success ? parsed.data : undefined;
}

/** Saves or clears (when `monthlyUsd` is undefined) an organization's monthly spend cap in USD. */
export async function writeOrgSpendCap(
  records: EncryptedRecordStore,
  orgId: number,
  monthlyUsd: number | undefined,
): Promise<void> {
  const scoped = orgRecords(records, orgId);
  if (monthlyUsd === undefined) {
    await scoped.destroy(ORG_SPEND_CAP_PATH);
    return;
  }
  const validated = spendCapUsdSchema.parse(monthlyUsd);
  for (;;) {
    const saved = await scoped.read<OrgSpendCapRecord>(ORG_SPEND_CAP_PATH);
    try {
      await scoped.write(ORG_SPEND_CAP_PATH, { monthlyUsd: validated }, saved?.version ?? 0);
      return;
    } catch (error) {
      if (!(error instanceof RecordStoreError) || error.status !== 409) throw error;
    }
  }
}

function minDefined(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return Math.min(left, right);
}

function utcMonthStart(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

function formatUsd(amount: number): string {
  return amount < 0.01 ? `$${amount.toFixed(4)}` : `$${amount.toFixed(2)}`;
}

export interface SpendCapGuard {
  /** Returns a refusal reason when any applicable spend cap is exhausted, else undefined. */
  check(key: TrialKey): Promise<string | undefined>;
  /** Tracks a completed call's spend until persisted so back-to-back calls cannot outrun writes. */
  track(usage: GatewayUsage, persist: Promise<void>): void;
}

export interface SpendCapGuardOptions {
  readonly spendTotals: (
    orgId: number,
    scope: { readonly trial?: string; readonly run?: string; readonly orgSince?: Date },
  ) => Promise<SpendTotals>;
  readonly orgMonthlyCap?: (orgId: number) => Promise<number | undefined>;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
}

/**
 * Enforces hard per-trial, per-run, and per-org monthly spend caps against `gateway_requests`,
 * combining persisted Postgres totals with any in-flight usage inserts in this process.
 */
export function createSpendCapGuard(options: SpendCapGuardOptions): SpendCapGuard {
  const envCaps = envSpendCaps(options.env);
  const now = options.now ?? (() => new Date());
  const pending = new Map<
    string,
    { orgId: number; run?: string; trial?: string; judge: boolean; costUsd: number; at: Date }
  >();

  return {
    track(usage, persist) {
      if (usage.costUsd === null || usage.costUsd <= 0) return;
      const recordedAt = now();
      // Prune stale unpersisted entries from prior UTC months so failed writes never grow unbounded.
      const monthStart = utcMonthStart(recordedAt);
      for (const [id, entry] of pending) if (entry.at < monthStart) pending.delete(id);
      pending.set(usage.requestId, {
        orgId: usage.orgId,
        ...(usage.tags.run ? { run: usage.tags.run } : {}),
        ...(usage.tags.trial ? { trial: usage.tags.trial } : {}),
        judge: usage.tags.judge === "true",
        costUsd: usage.costUsd,
        at: recordedAt,
      });
      // Only evict once persisted to Postgres; failed inserts remain counted in memory so caps
      // never undercount after a database write error.
      void persist.then(
        () => {
          pending.delete(usage.requestId);
        },
        () => undefined,
      );
    },
    async check(key) {
      const orgCap = minDefined(await options.orgMonthlyCap?.(key.orgId), envCaps.orgMonthlyUsd);
      const trialTag = !key.judge ? key.tags.trial : undefined;
      const runTag = !key.judge ? key.tags.run : undefined;
      const trialCap = trialTag ? minDefined(key.spendCap?.trialUsd, envCaps.trialUsd) : undefined;
      const runCap = runTag ? minDefined(key.spendCap?.runUsd, envCaps.runUsd) : undefined;
      if (trialCap === undefined && runCap === undefined && orgCap === undefined) return undefined;

      const orgSince = orgCap !== undefined ? utcMonthStart(now()) : undefined;
      const recorded = await options.spendTotals(key.orgId, {
        ...(trialCap !== undefined && trialTag ? { trial: trialTag } : {}),
        ...(runCap !== undefined && runTag ? { run: runTag } : {}),
        ...(orgSince ? { orgSince } : {}),
      });
      let trialSpent = recorded.trialUsd;
      let runSpent = recorded.runUsd;
      let orgSpent = recorded.orgUsd;
      for (const entry of pending.values()) {
        if (entry.orgId !== key.orgId) continue;
        if (orgSince && entry.at >= orgSince) orgSpent += entry.costUsd;
        if (!entry.judge) {
          if (trialCap !== undefined && entry.trial === trialTag) trialSpent += entry.costUsd;
          if (runCap !== undefined && entry.run === runTag) runSpent += entry.costUsd;
        }
      }

      if (trialCap !== undefined && trialSpent >= trialCap)
        return `Spend cap reached: trial spent ${formatUsd(trialSpent)} of ${formatUsd(trialCap)} limit.`;
      if (runCap !== undefined && runSpent >= runCap)
        return `Spend cap reached: run spent ${formatUsd(runSpent)} of ${formatUsd(runCap)} limit.`;
      if (orgCap !== undefined && orgSpent >= orgCap)
        return `Spend cap reached: organization spent ${formatUsd(orgSpent)} of ${formatUsd(orgCap)} monthly limit.`;
      return undefined;
    },
  };
}
