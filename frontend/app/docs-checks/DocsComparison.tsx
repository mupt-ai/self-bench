/** biome-ignore-all lint/a11y/noRedundantRoles: The table uses CSS grid on phones; explicit roles preserve table semantics. */
import { ArrowUpRight } from "lucide-react";
import { useId, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { evaluationTaskKey } from "../../../src/contracts/evaluation";
import { costTotal } from "../../../src/evaluation/cost/total";
import { compareDocs } from "../../../src/evaluation/docs-comparison";
import type { EvaluationRun } from "../../shared/api/evaluation";
import { dollars } from "../../shared/evaluation/benchmark";
import { cn } from "../../shared/ui/cn";
import { chipStyles, DataTable, EmptyState, SectionHeader, Select } from "../../shared/ui/ui";
import { OutcomeCircle } from "../evaluation/ResultsMarks";
import { momentLabel } from "../evaluation/results-presentation";
import { taskPagePath } from "../task/review-queue";
import { type DocsResultCheck, docsResultChecks } from "./docs-result-checks";

const changes = {
  improved: { label: "Improved", tone: "text-brand bg-brand/10" },
  regressed: { label: "Regressed", tone: "text-destructive bg-destructive/10" },
  inconclusive: { label: "Inconclusive", tone: "text-warning bg-warning/10" },
  unchanged: { label: "Unchanged", tone: "" },
};
const changeOrder = ["improved", "regressed", "inconclusive", "unchanged"] as const;

export function DocsComparison({
  runs,
  pages,
  titles,
}: {
  runs: readonly EvaluationRun[];
  pages: string;
  /** Dataset task titles by evaluationTaskKey; a task without one shows its ID. */
  titles: ReadonlyMap<string, string>;
}) {
  const [search, setSearch] = useSearchParams();
  const pickerId = useId();
  const checks = docsResultChecks(runs);
  const selected = search.get("check");
  const check = selected ? checks.find(({ id }) => id === selected) : checks[0];
  const options = checks.map(({ id, name, model, createdAt }) => ({
    id,
    label: `${name} · ${momentLabel(createdAt)} · ${model}`,
  }));
  const labelCounts = new Map<string, number>();
  for (const { label } of options) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  if (!checks.length && !selected)
    return (
      <EmptyState title="No Comparisons Yet">
        No runs belong to a documentation comparison. Open Run History to inspect individual runs.
      </EmptyState>
    );
  return (
    <section aria-label="Documentation Comparison" className="space-y-5">
      {!!checks.length && (
        <div className="flex flex-wrap items-end justify-between gap-3">
          <label
            htmlFor={pickerId}
            className="grid w-full min-w-0 gap-1.5 text-xs text-faint sm:w-[26rem]"
          >
            Documentation Check
            <Select
              id={pickerId}
              value={check?.id ?? selected ?? ""}
              onChange={(event) =>
                setSearch({ check: event.target.value }, { preventScrollReset: true })
              }
            >
              {!check && selected && (
                <option value={selected} disabled>
                  Check Unavailable
                </option>
              )}
              {options.map(({ id, label }) => (
                <option key={id} value={id}>
                  {(labelCounts.get(label) ?? 0) > 1 ? `${label} · ${id.slice(0, 8)}` : label}
                </option>
              ))}
            </Select>
          </label>
          {check && (
            <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-sm">
              <span className="text-muted-foreground">{check.harness}</span>
              <Link
                className="inline-flex items-center gap-1 rounded-sm text-muted-foreground underline decoration-border underline-offset-4 hover:text-brand focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                to={`?${new URLSearchParams({
                  view: "runs",
                  check: check.id,
                  run: [check.before?.id, check.after?.id].filter(Boolean).join(","),
                })}`}
              >
                Inspect Runs <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </Link>
            </div>
          )}
        </div>
      )}
      {check ? (
        <CheckResults key={check.id} check={check} pages={pages} titles={titles} />
      ) : (
        <EmptyState title="Check Unavailable">
          This check hasn’t appeared yet or is no longer in the run history.
        </EmptyState>
      )}
    </section>
  );
}

function CheckResults({
  check,
  pages,
  titles,
}: {
  check: DocsResultCheck;
  pages: string;
  titles: ReadonlyMap<string, string>;
}) {
  const [filter, setFilter] = useState<keyof typeof changes | "all">("all");
  const { tasks, counts, paired, beforePassed, afterPassed } = compareDocs(
    check.before?.trials ?? [],
    check.after?.trials ?? [],
  );
  const beforeLabel = check.baseline ? "Without Docs" : "Before";
  const afterLabel = check.baseline ? "With Docs" : "After";
  const pending = [check.before, check.after].some(
    (run) => run?.status === "queued" || run?.status === "running",
  );
  if (!tasks.length)
    return (
      <EmptyState title={pending ? "Waiting for Results" : "No Task Results"}>
        {pending
          ? "Task results will appear as the check runs."
          : "Inspect the runs for status and error details."}
      </EmptyState>
    );

  const beforeCosts = runCosts(check.before);
  const afterCosts = runCosts(check.after);
  const names = new Map<string, number>();
  const rows = tasks.map((task) => {
    const key = evaluationTaskKey(task.runId, task.taskId);
    const title = titles.get(key);
    const name = title ?? task.taskId;
    names.set(name, (names.get(name) ?? 0) + 1);
    return { ...task, key, title, name };
  });
  const shown = rows.filter((row) => filter === "all" || row.change === filter);
  return (
    <>
      <section aria-label="Passes on Matched Tasks">
        <SectionHeader
          title="Passes on Matched Tasks"
          description="Only tasks with a pass or fail grade on both sides count toward this comparison. Missing grades and run errors are inconclusive, not failures. Model cost includes all priced tasks in each run, even inconclusive ones."
        />
        <dl className="grid grid-cols-2 gap-px border border-border bg-border">
          {[
            [beforeLabel, beforePassed, beforeCosts.label],
            [afterLabel, afterPassed, afterCosts.label],
          ].map(([label, passed, cost]) => (
            <div key={label} className="min-w-0 bg-card px-4 py-3 sm:px-5 sm:py-4">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="mt-1 text-2xl font-medium tracking-[-0.03em] tabular-nums">
                {paired ? (
                  <>
                    {passed}
                    <span className="text-base font-normal text-muted-foreground"> / {paired}</span>
                  </>
                ) : (
                  "—"
                )}
              </dd>
              <dd className="mt-1 text-xs tabular-nums text-muted-foreground">
                Model Cost: {cost}
              </dd>
            </div>
          ))}
        </dl>
        {paired === 0 && (
          <p className="mt-2 text-sm text-muted-foreground">
            No tasks have a pass or fail grade on both sides yet.
          </p>
        )}
      </section>
      <section aria-label="Task Results">
        <SectionHeader title="Task Results" />
        <fieldset className="mb-3 flex flex-wrap gap-1.5">
          <legend className="sr-only">Filter by Change</legend>
          {(["all", ...changeOrder] as const).map((change) => {
            const count = change === "all" ? tasks.length : counts[change];
            return (
              <button
                type="button"
                key={change}
                aria-pressed={filter === change}
                onClick={() => setFilter(change)}
                className={cn(
                  "inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  filter === change
                    ? "border-brand/40 bg-brand/10 text-foreground"
                    : "border-border text-muted-foreground hover:border-foreground/40 hover:bg-accent hover:text-foreground",
                )}
              >
                {change === "all" ? "All Tasks" : changes[change].label}
                <span className="tabular-nums text-muted-foreground">{count}</span>
              </button>
            );
          })}
        </fieldset>
        {shown.length ? (
          <DataTable
            role="table"
            aria-label="Task Comparison"
            className="max-sm:block max-sm:[&_thead]:block max-sm:[&_tbody]:block max-sm:[&_tr]:grid max-sm:[&_tr]:grid-cols-3 max-sm:[&_th:first-child]:sr-only max-sm:[&_th]:whitespace-normal max-sm:[&_td:first-child]:col-span-3 max-sm:[&_td:first-child]:pb-0 max-sm:[&_td:not(:first-child)]:border-0 max-sm:[&_td]:px-2.5 max-sm:[&_th]:px-2.5"
          >
            <thead role="rowgroup" className="bg-muted">
              <tr role="row">
                <th role="columnheader" scope="col">
                  Task
                </th>
                <th role="columnheader" scope="col" className="sm:w-32">
                  {beforeLabel}
                </th>
                <th role="columnheader" scope="col" className="sm:w-32">
                  {afterLabel}
                </th>
                <th role="columnheader" scope="col" className="sm:w-36">
                  Change
                </th>
              </tr>
            </thead>
            <tbody role="rowgroup">
              {shown.map(({ key, runId, taskId, title, name, before, after, change }) => (
                <tr key={key} role="row">
                  <td role="cell" className="[overflow-wrap:anywhere]">
                    <Link
                      to={taskPagePath(pages, { runId, taskId })}
                      className="rounded-sm font-medium underline decoration-foreground/25 underline-offset-4 hover:text-brand focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      {title ?? <code className="font-mono text-xs">{taskId}</code>}
                    </Link>
                    {(names.get(name) ?? 0) > 1 && (
                      <small className="font-mono">{title ? `${taskId} · ${runId}` : runId}</small>
                    )}
                  </td>
                  <td role="cell">
                    <CheckOutcome outcome={before} cost={beforeCosts.byTask.get(key)} />
                  </td>
                  <td role="cell">
                    <CheckOutcome outcome={after} cost={afterCosts.byTask.get(key)} />
                  </td>
                  <td role="cell">
                    <span className={cn(chipStyles, changes[change].tone)}>
                      {changes[change].label}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        ) : (
          <p className="panel px-4 py-3 text-sm text-muted-foreground" role="status">
            No tasks match this filter.
          </p>
        )}
      </section>
    </>
  );
}

function runCosts(run?: EvaluationRun) {
  const trials = run?.trials ?? [];
  const { total, known } = costTotal(trials);
  const byTask = new Map(trials.map((t) => [evaluationTaskKey(t.runId, t.taskId), t.apiCostUsd]));
  const coverage = known < trials.length ? ` (${known}/${trials.length} priced)` : "";
  return { byTask, label: known ? dollars(total) + coverage : "—" };
}

function CheckOutcome({
  outcome,
  cost,
}: {
  outcome: ReturnType<typeof compareDocs>["tasks"][number]["before"];
  cost: number | undefined;
}) {
  return (
    <div className="grid gap-0.5 text-xs tabular-nums text-muted-foreground">
      {outcome === "missing" ? "Missing" : <OutcomeCircle outcome={outcome} />}
      {cost !== undefined && <span>{dollars(cost)}</span>}
    </div>
  );
}
