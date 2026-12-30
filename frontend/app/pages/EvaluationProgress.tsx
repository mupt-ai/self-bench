import { CirclePause } from "lucide-react";
import type { RunningJob } from "../../../src/contracts/activity";

/** A run's state and finished trials in Running Now. */
export function EvaluationProgress({ job }: { job: Extract<RunningJob, { kind: "evaluation" }> }) {
  return (
    <div className="grid gap-1.5 text-xs text-muted-foreground tabular-nums">
      <span>
        <span className="font-medium text-foreground">
          {job.state === "blocked" ? (
            <>
              <CirclePause aria-hidden="true" className="mr-1 inline size-3.5 align-[-0.2em]" />
              Blocked
            </>
          ) : job.state === "starting" ? (
            "Starting"
          ) : (
            `${job.active} active`
          )}
        </span>{" "}
        · {job.done}/{job.total} done
      </span>
      <span className="h-1 overflow-hidden rounded-full bg-muted">
        <span
          className="block h-full bg-brand"
          style={{ width: `${(100 * job.done) / job.total}%` }}
        />
      </span>
    </div>
  );
}
