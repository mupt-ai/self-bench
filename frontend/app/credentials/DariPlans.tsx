import { ExternalLink } from "lucide-react";
import React from "react";
import type { CredentialInfo } from "../../../src/db/credentials";
import type { DariLinkStatus } from "../../../src/gateway/dari-link/connection";
import { windowLabel } from "../../../src/gateway/subscriptions/limits";
import { evaluationRequest } from "../../shared/api/evaluation";
import { Skeleton } from "../primitives/LoadingSkeleton";
import { formatResetTime, type UsageLimit, UsageLimits } from "./UsageLimits";

// Each plan's row and usage limits as dari.dev's subscriptions list draws them
// (dari-mono dari-frontend/src/components/SubscriptionCredentials.tsx).

type Plan = Extract<DariLinkStatus, { plans: unknown }>["plans"][number];

/**
 * Each plan or key a Dari connection shares, as Dari reports it now: one row per plan with its
 * account, and a meter per usage limit with when it resets.
 */
export function DariPlans({ org, credential }: { org: string; credential: CredentialInfo }) {
  const credentialId = credential.id;
  const [status, setStatus] = React.useState<DariLinkStatus>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload plan status when credentials refresh, even if the id is unchanged.
  React.useEffect(() => {
    let live = true;
    evaluationRequest<DariLinkStatus>(
      `/api/orgs/${encodeURIComponent(org)}/credentials/${credentialId}/dari-status`,
    )
      .then((next) => live && setStatus(next))
      .catch(
        (error: unknown) =>
          live &&
          setStatus({
            error: error instanceof Error ? error.message : "Could not reach Dari.",
            unlinked: false,
          }),
      );
    return () => {
      live = false;
    };
  }, [org, credentialId, credential]);
  if (!status)
    return (
      <div role="status" aria-label="Loading Plans" className="border-t border-border px-4 py-3">
        <Skeleton className="h-4 w-48 max-w-full" />
      </div>
    );
  if ("error" in status)
    return (
      <p className="border-t border-border px-4 py-3 text-xs text-muted-foreground">
        {status.error}
      </p>
    );
  return (
    <>
      <ul className="divide-y divide-border border-t border-border">
        {status.plans.map((plan) => (
          <PlanRow key={plan.id} plan={plan} />
        ))}
      </ul>
      <div className="border-t border-border px-4 py-2">
        <a
          href={status.manageUrl}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          Manage on Dari
          <ExternalLink className="ml-1.5 size-3" aria-hidden="true" />
        </a>
      </div>
    </>
  );
}

function PlanRow({ plan }: { plan: Plan }) {
  const key = plan.kind === "api_key";
  const displayName = key ? plan.plan : (plan.account_email ?? plan.title);
  const details = [key || displayName === plan.title ? null : plan.title, keptBy(plan)].filter(
    Boolean,
  );
  const unavailable = unavailableLabel(plan);
  const limits = usageLimits(plan);
  return (
    <li className="px-4 py-3 transition-colors hover:bg-muted/30">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{displayName}</span>
          {unavailable ? (
            <span className="rounded-sm border border-border px-1.5 py-px text-xs text-faint">
              {unavailable}
            </span>
          ) : null}
        </div>
        {details.length > 0 ? (
          <p className="mt-1 truncate text-xs text-muted-foreground">{details.join(" · ")}</p>
        ) : null}
      </div>
      <UsageLimits limits={limits} />
    </li>
  );
}

/** Where the plan's sign-in lives, as Dari reports it; gateways before keep modes say nothing. */
function keptBy(plan: Plan): string | null {
  if (plan.kept_by === "app") return "Kept by SelfBench";
  if (plan.kept_by === "dari") return "Kept by Dari";
  if (plan.kept_by === "device") return plan.device ? `On ${plan.device.name}` : "On Your Computer";
  return null;
}

/** Why a plan cannot serve now, or null when it can. */
function unavailableLabel(plan: Plan): string | null {
  if (plan.state === "ready") return null;
  if (plan.reason === "plan_moved" || plan.reason === "credentials_missing")
    return "Reconnect Needed";
  if (plan.reason === "link_device_offline") return "Computer Offline";
  if (plan.reason === "model_not_granted") return "Unavailable";
  const until = availableAt(plan);
  return until ? `At Limit Until ${formatResetTime(until)}` : "At Limit";
}

// A plan at its limit is back when Dari says; a key at its owner's limit, when that limit resets.
function availableAt(plan: Plan): string | null {
  return plan.state === "user_limit"
    ? (plan.available_at ?? plan.limit_resets_at ?? null)
    : plan.available_at;
}

/**
 * Every limit the plan runs against that has not reset, shortest window first, then an API key's
 * monthly spend limit when its owner set one.
 */
function usageLimits(plan: Plan): UsageLimit[] {
  const now = Date.now();
  const windows: UsageLimit[] = plan.usage
    .filter((window) => Date.parse(window.resets_at) > now)
    .sort((a, b) => a.window_minutes - b.window_minutes)
    .map((window) => ({
      key: `window-${window.model_family ?? "shared"}-${window.window_minutes}`,
      label: windowLabel(window.window_minutes, window.model_family),
      utilization: window.utilization,
      resetsAt: window.resets_at,
    }));
  const limit = plan.monthly_limit_usd;
  if (limit == null || limit <= 0) return windows;
  const spent = plan.spent_usd ?? 0;
  return [
    ...windows,
    {
      key: "monthly-spend",
      label: "Monthly Spend",
      utilization: plan.state === "user_limit" ? Math.max(1, spent / limit) : spent / limit,
      resetsAt: plan.limit_resets_at ?? null,
      amount: `${dollars(spent)} / ${dollars(limit)}`,
    },
  ];
}

const dollars = (value: number) =>
  value.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
    maximumFractionDigits: 2,
  });
