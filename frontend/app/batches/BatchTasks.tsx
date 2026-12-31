import { ArrowRight } from "lucide-react";
import { useState } from "react";
import { Link, useLocation } from "react-router";
import { cn } from "../../shared/ui/cn";
import { Button, EmptyState, SectionHeader } from "../../shared/ui/ui";
import { GhostTasks } from "../primitives/ghosts";
import { queueState } from "../task/review-queue";
import { DifficultyStamp } from "../task/state";
import type { BatchTaskRow, BatchView } from "./source";

const tones = { running: "text-warning", success: "text-success", failure: "text-destructive" };

/** A batch's tasks, filtered by how each stands. Rows that have a task open it. */
export function BatchTasks({
  tasks: { rows, empty },
  dataset,
}: {
  tasks: NonNullable<BatchView["tasks"]>;
  dataset: string;
}) {
  const [filter, setFilter] = useState("all");
  const results = [...new Set(rows.map((row) => row.result))];
  const visible = rows.filter((row) => filter === "all" || row.result === filter);
  const location = useLocation();
  const linkState = queueState(
    visible.flatMap((row) => (row.task ? [row.task] : [])),
    location.pathname + location.search,
    "Batch",
  );
  // A column no row fills is left out, so the rest are not pushed into a narrow strip.
  const difficulty = rows.some((row) => row.difficulty);
  const stage = rows.some((row) => row.stage);
  const columns = cn(
    "grid items-center gap-3 px-4",
    difficulty && stage
      ? "lg:grid-cols-[minmax(0,1fr)_5rem_10rem_10rem]"
      : difficulty
        ? "lg:grid-cols-[minmax(0,1fr)_5rem_10rem]"
        : stage
          ? "lg:grid-cols-[minmax(0,1fr)_10rem_10rem]"
          : "lg:grid-cols-[minmax(0,1fr)_10rem]",
  );
  const cells = (row: BatchTaskRow) => (
    <>
      <span className="min-w-0">
        <span className={cn("block break-words text-sm font-medium", row.mono && "font-mono")}>
          {row.title}
        </span>
        {row.note && (
          <span className="mt-1 block break-words text-xs text-muted-foreground">{row.note}</span>
        )}
        {row.error && (
          <span className="mt-1 block break-words text-xs text-destructive">{row.error}</span>
        )}
      </span>
      <span className="flex flex-wrap items-center gap-x-5 gap-y-2 lg:contents">
        {/* An empty cell keeps the wide layout's columns; stacked, it would only indent the rest. */}
        {difficulty && (
          <span className={cn("inline-flex", !row.difficulty && "max-lg:hidden")}>
            <DifficultyStamp difficulty={row.difficulty ?? ""} />
          </span>
        )}
        {stage && (
          <span className={cn("text-xs text-muted-foreground", !row.stage && "max-lg:hidden")}>
            {row.stage}
          </span>
        )}
        <span className={cn("text-xs", row.tone ? tones[row.tone] : "text-muted-foreground")}>
          {row.result}
        </span>
      </span>
    </>
  );
  return (
    <section className="mt-6">
      <SectionHeader title="Tasks">
        <Link
          to={{ pathname: dataset, search: location.search }}
          className="inline-flex items-center gap-2 text-sm font-medium text-muted-foreground hover:text-foreground"
        >
          View Dataset <ArrowRight className="size-3.5" aria-hidden="true" />
        </Link>
      </SectionHeader>
      {rows.length > 0 && (
        <fieldset className="mb-3 flex flex-wrap gap-2" aria-label="Filter Tasks">
          {["all", ...results].map((key) => (
            <Button
              key={key}
              size="small"
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
              className={
                filter === key
                  ? "border-foreground/40 bg-foreground/15 text-foreground hover:bg-foreground/15"
                  : undefined
              }
            >
              {key === "all" ? "All Tasks" : key}{" "}
              <span className="tabular-nums">
                {key === "all" ? rows.length : rows.filter((row) => row.result === key).length}
              </span>
            </Button>
          ))}
        </fieldset>
      )}
      {rows.length ? (
        <>
          <div
            className={cn(columns, "mb-2 hidden text-xs font-medium text-muted-foreground lg:grid")}
            aria-hidden="true"
          >
            <span>Task</span>
            {difficulty && <span>Difficulty</span>}
            {stage && <span>Stage</span>}
            <span>Activity or Result</span>
          </div>
          <ul className="panel divide-y divide-border" aria-label="Batch Tasks">
            {visible.map((row) => (
              <li key={row.key}>
                {row.to ? (
                  <Link
                    to={row.to}
                    state={linkState}
                    className={cn(columns, "py-3.5 hover:bg-accent")}
                  >
                    {cells(row)}
                  </Link>
                ) : (
                  <div className={cn(columns, "py-3.5")}>{cells(row)}</div>
                )}
              </li>
            ))}
          </ul>
          {!visible.length && (
            <EmptyState title="No Matching Tasks" visual={<GhostTasks />}>
              No tasks currently match this filter. Choose All Tasks to see the batch.
            </EmptyState>
          )}
        </>
      ) : (
        // The ghost shows only while tasks are still on the way.
        <EmptyState visual={empty.pending ? <GhostTasks /> : undefined} title={empty.title}>
          {empty.body}
        </EmptyState>
      )}
    </section>
  );
}
