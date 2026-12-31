import { cn } from "../../shared/ui/cn";
import type { BatchMetric } from "./source";

/** Progress belongs on the batch page; creation only collects the next batch's settings. */
export function BatchProgress({
  metrics,
  discovered,
}: {
  metrics: readonly BatchMetric[];
  /** What the batch found to work on, such as `12 Candidates Discovered`. */
  discovered: string;
}) {
  return (
    <section className="panel" aria-label="Batch Progress">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <h2 className="text-sm font-medium">Batch Progress</h2>
        <span className="text-xs text-muted-foreground">{discovered}</span>
      </div>
      <dl className={cn("grid", metrics.length === 4 ? "grid-cols-4" : "grid-cols-5")}>
        {metrics.map(([label, count, color]) => (
          <div
            key={label}
            className="flex flex-col border-r border-border px-2 py-3 last:border-r-0 sm:px-4 sm:py-4"
          >
            <dt className="flex-1 text-xs text-muted-foreground">{label}</dt>
            <dd
              className={cn(
                "mt-2 text-2xl leading-none font-medium tabular-nums",
                count ? color : "text-muted-foreground",
              )}
            >
              {count ?? "—"}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
