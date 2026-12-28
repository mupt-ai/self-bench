import type { ReactNode } from "react";
import { Link } from "react-router";
import type { CredentialInfo } from "../../../src/db/credentials";
import type { EvaluationRun } from "../../shared/api/evaluation";
import { dollars } from "../../shared/evaluation/benchmark";
import { cn } from "../../shared/ui/cn";
import { CancelEvaluation } from "./CancelEvaluation";
import { DeleteRun } from "./DeleteRun";
import { ResultMetric } from "./ResultScores";
import { OutcomeFilter } from "./ResultsFilters";
import { NoValue, ResultsStatus } from "./ResultsMarks";
import { DoneCell, sortedEntries, TaskHeadings, TaskRow, taskEntries } from "./ResultsTaskRows";
import { BATCH_CHEVRON, BATCH_INDENT, Elbow, TASK_INDENT, Toggle } from "./ResultsTree";
import { ResumeEvaluation } from "./ResumeEvaluation";
import { RetryErroredTasks } from "./RetryErroredTasks";
import { type Batch, type Outcome, type TaskResult, tally } from "./results-model";
import { blockedNote, momentLabel, outcomeSummary } from "./results-presentation";
import type { Sort } from "./results-view";

/** A run's heading: when it started, linking to its expanded table row, and its route. */
export function BatchHeading({ batch }: { batch: Batch }) {
  const route = batch.source ? `${batch.route} · from ${batch.source}` : batch.route;
  return (
    <>
      <Link
        className="shrink-0 rounded-sm font-medium hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        to={`?run=${encodeURIComponent(batch.id)}`}
        title="Show Run"
      >
        {momentLabel(batch.createdAt)}
      </Link>
      <span className="min-w-0 max-w-full truncate text-muted-foreground" title={route}>
        {route}
      </span>
    </>
  );
}

/** Who started some results' runs: one name, or a few. */
export function startersOf(results: readonly TaskResult[]): string {
  return [...new Set(results.map((result) => result.run.startedBy))].join(", ");
}

/**
 * A run under a configuration and its tasks when it's open, which can be filtered by result and
 * sorted.
 */
export function ResultGroupRows({
  name,
  heading,
  results,
  showScores = false,
  statusOf,
  open,
  shown,
  sort,
  onToggle,
  onToggleOutcome,
  onSort,
  onOpenTask,
  run,
  baseUrl,
  pages,
  credentials = [],
  onChanged,
  onRetryStarted,
}: {
  /** What the group is, for its toggle's label: "the Sep 29, 16:19 Run". */
  name: string;
  heading: ReactNode;
  results: readonly TaskResult[];
  showScores?: boolean;
  /** What the status circle reads, when more than the results: tasks being run again, say. */
  statusOf?: readonly TaskResult[];
  open: boolean;
  /** The result states shown. */
  shown: ReadonlySet<Outcome>;
  sort: Sort | undefined;
  onToggle(): void;
  onToggleOutcome(outcome: Outcome): void;
  onSort(by: Sort["by"]): void;
  onOpenTask(result: TaskResult): void;
  run?: EvaluationRun | undefined;
  baseUrl?: string;
  /** Where the scope's pages live, for the batch a retry starts. */
  pages?: string;
  /** The org's saved credentials, for a retry's sandbox. */
  credentials?: readonly CredentialInfo[];
  onChanged?(run: EvaluationRun): void;
  onRetryStarted?(batchId: string): void;
}) {
  const totals = tally(results);
  const blocked = blockedNote(results);
  const live = run?.status === "running" || run?.status === "queued";
  const entries = taskEntries(results);
  // A row is one setting's share of its run: one harness.
  const harness = results[0]?.trial.harness;
  const tasks = sortedEntries(
    entries.filter((entry) => shown.has(entry.outcome)),
    sort,
  );
  return (
    <>
      <tr className="bg-background" data-run-id={run?.id}>
        <td className={cn("relative", BATCH_INDENT)}>
          <Toggle
            open={open}
            chevron={BATCH_CHEVRON}
            label={`${open ? "Hide" : "Show"} Tasks for ${name}`}
            title={`${open ? "Hide" : "Show"} Tasks`}
            onToggle={onToggle}
          />
          <Elbow />
          <div className="space-y-0.5 text-xs tabular-nums">
            <div className="flex flex-wrap items-baseline gap-x-2">{heading}</div>
            <div className="whitespace-normal text-muted-foreground">
              {outcomeSummary(results, showScores)}
            </div>
          </div>
        </td>
        <td>
          <ResultsStatus results={statusOf ?? results} />
        </td>
        <td className="truncate text-xs text-muted-foreground">{startersOf(results)}</td>
        <DoneCell finished={totals.finished} total={results.length} counts={totals.counts} />
        <td className="text-right tabular-nums">
          <ResultMetric totals={totals} total={results.length} showScores={showScores} />
          {blocked && <span className="block text-xs text-muted-foreground">{blocked}</span>}
        </td>
        <td className="text-right tabular-nums">
          {totals.costPerTask === undefined ? <NoValue width={6} /> : dollars(totals.costPerTask)}
        </td>
        {/* Keep the action reachable on narrow screens while the metrics scroll. */}
        <td className="sticky right-0 bg-background px-2! py-1! shadow-[-1px_0_var(--border)]">
          {run && !run.sourceRepository && baseUrl && onChanged && (
            <DeleteRun
              endpoint={`${baseUrl}/${encodeURIComponent(run.id)}/delete`}
              live={live}
              onDeleted={onChanged}
            />
          )}
        </td>
      </tr>
      {open && (
        <>
          {run && (run.error || run.blocked || (baseUrl && onChanged)) && (
            <tr>
              <td colSpan={7} className={cn(TASK_INDENT, "whitespace-normal!")}>
                <div className="flex flex-wrap items-center justify-between gap-3 text-sm [overflow-wrap:anywhere]">
                  <span className={run.blocked ? "text-destructive" : "text-muted-foreground"}>
                    {run.blocked
                      ? `Blocked: ${run.blocked.reason}${
                          run.blocked.retryableGradingCount > 0
                            ? ` · ${run.blocked.retryableGradingCount} ${
                                run.blocked.retryableGradingCount === 1 ? "trial" : "trials"
                              } preserved for grading retry.`
                            : ""
                        }`
                      : (run.error ??
                        [
                          run.sandbox,
                          `started by ${run.startedBy}`,
                          // A member's own run, counted in its group, is managed from its repository.
                          ...(run.sourceRepository ? [`from ${run.sourceRepository}`] : []),
                        ].join(" · "))}
                  </span>
                  {baseUrl && onChanged && (
                    <span className="flex flex-wrap gap-2">
                      {pages && harness && (
                        <RetryErroredTasks
                          run={run}
                          harness={harness}
                          url={baseUrl}
                          pages={pages}
                          credentials={credentials}
                          onStarted={onRetryStarted}
                        />
                      )}
                      {live && run.blocked && !run.sourceRepository && (
                        <ResumeEvaluation<EvaluationRun>
                          endpoint={`${baseUrl}/${encodeURIComponent(run.id)}/resume`}
                          onResumed={onChanged}
                        />
                      )}
                      {live && !run.sourceRepository && (
                        <CancelEvaluation<EvaluationRun>
                          endpoint={`${baseUrl}/${encodeURIComponent(run.id)}/cancel`}
                          subject="Run"
                          onCancelled={onChanged}
                        />
                      )}
                    </span>
                  )}
                </div>
              </td>
            </tr>
          )}
          <tr>
            <td colSpan={7} className={cn("relative", TASK_INDENT)}>
              <OutcomeFilter
                outcomes={entries.map((entry) => entry.outcome)}
                selected={shown}
                onToggle={onToggleOutcome}
              />
            </td>
          </tr>
          <TaskHeadings showScores={showScores} sort={sort} onSort={onSort} />
          {tasks.map((entry) => (
            <TaskRow key={entry.key} entry={entry} showScores={showScores} onOpen={onOpenTask} />
          ))}
        </>
      )}
    </>
  );
}
