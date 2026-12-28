import { cn } from "../../shared/ui/cn";
import { type BatchStatus, batchIsTerminal } from "./batch-api";
import { activityCounts } from "./task-activity";

/** Progress belongs on the batch page; creation only collects the next batch's settings. */
export function BatchProgress({ status }: { status: BatchStatus }) {
  const counts = activityCounts(status);
  const terminal = batchIsTerminal(status.phase);
  const metrics = [
    ["Verified", status.accepted, "text-success"],
    ...(terminal
      ? [["Stopped", status.tasks ? counts.stopped : undefined, ""] as const]
      : [
          ["Running", status.tasks ? counts.running : undefined, "text-warning"] as const,
          ["Queued", status.tasks ? counts.queued : undefined, ""] as const,
        ]),
    ["Rejected", status.rejected, ""],
    ["Failed", status.tasks ? counts.infrastructure_failed : undefined, "text-destructive"],
  ] as const;
  return <BatchMetrics metrics={metrics} discovered={status.discovered} />;
}
export function BatchMetrics({
  metrics,
  discovered,
}: {
  metrics: readonly (readonly [string, number | undefined, string])[];
  discovered: number | undefined;
}) {
  return (
    <section className="panel" aria-label="Batch Progress">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <h2 className="text-sm font-medium">Batch Progress</h2>
        <span className="text-xs text-muted-foreground">
          {discovered ?? "—"} Candidates Discovered
        </span>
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
