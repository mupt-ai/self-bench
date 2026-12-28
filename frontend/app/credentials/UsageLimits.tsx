import { cn } from "../../shared/ui/cn";

export type UsageLimit = {
  key: string;
  label: string;
  utilization: number;
  resetsAt: string | null;
  /** What an API key's spend limit shows in place of a percentage: "$12.30 / $50". */
  amount?: string;
};

const ONE_WEEK_MS = 7 * 24 * 60 * 60_000;

// One row per limit: its name, a meter that turns red at the limit, how much
// is used, and when it resets.
export function UsageLimits({ limits }: { limits: UsageLimit[] }) {
  if (limits.length === 0) return null;
  return (
    <dl className="mt-2 grid grid-cols-[minmax(min-content,1fr)_auto_auto] items-center gap-x-3 gap-y-2 text-xs sm:grid-cols-[6rem_minmax(3rem,1fr)_minmax(5.5rem,auto)_7rem] sm:gap-x-4 lg:grid-cols-[8rem_minmax(3rem,1fr)_minmax(5.5rem,auto)_8rem]">
      {limits.map((limit) => {
        const percent = Math.min(100, Math.round(limit.utilization * 100));
        const reached = percent >= 100;
        return (
          <div key={limit.key} className="contents">
            <dt className="text-faint">{limit.label}</dt>
            {/* Phones keep the numbers and drop the bar. */}
            <dd className="hidden sm:block">
              {/* biome-ignore lint/a11y/useSemanticElements: a styled bar, as dari.dev draws it. */}
              <span
                role="meter"
                aria-label={`${limit.label} Usage`}
                aria-valuenow={percent}
                aria-valuemin={0}
                aria-valuemax={100}
                className="block h-1 w-full overflow-hidden rounded-full bg-muted"
              >
                <span
                  className={cn(
                    "block h-full rounded-full",
                    reached ? "bg-destructive" : "bg-brand",
                  )}
                  style={{ width: `${Math.max(percent, 1)}%` }}
                />
              </span>
            </dd>
            <dd
              className={cn(
                "whitespace-nowrap text-right tabular-nums",
                reached ? "text-destructive" : "text-foreground",
              )}
            >
              {limit.amount ?? (reached ? "Limit Reached" : `${percent}%`)}
            </dd>
            <dd className="whitespace-nowrap text-right text-muted-foreground">
              {limit.resetsAt ? `Resets ${formatResetTime(limit.resetsAt)}` : null}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

// Today's resets show the time, this week's the weekday, later ones the date:
// a weekday alone does not say which week a monthly window resets in.
export function formatResetTime(value: string): string {
  const date = new Date(value);
  if (date.toDateString() === new Date().toDateString()) {
    return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }
  return date.getTime() - Date.now() < ONE_WEEK_MS
    ? date.toLocaleDateString(undefined, { weekday: "short", hour: "numeric" })
    : date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
