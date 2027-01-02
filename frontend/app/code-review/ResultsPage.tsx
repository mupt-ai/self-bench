import { useEffect, useState } from "react";
import { Link } from "react-router";
import { VALIDATIONBENCH_PROTOCOL } from "../../../src/code-review/scoring";
import {
  buttonStyles,
  EmptyState,
  Notice,
  PageContent,
  PageHeader,
  Select,
} from "../../shared/ui/ui";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { useDocumentTitle } from "../session";
import { ArchivedResults } from "./ArchivedResults";
import { caseLabel } from "./CaseRow";
import { useCodeReview } from "./CodeReviewLayout";
import { ReviewResults } from "./ReviewResults";

import { type RunJob, useReviewRunJobs } from "./useReviewRunJobs";

/** Every review of the repository's cases, or of one case. */
export function CodeReviewResultsPage() {
  const { label, pages } = useEvaluationScope();
  const { base, data, error, reload } = useCodeReview();
  const { jobs, error: statusError } = useReviewRunJobs(base, reload);
  useDocumentTitle(`Results · ${label} · Code Review · SelfBench`);
  const [caseId, setCaseId] = useState("");
  const latest = jobs?.[0];
  const job = !caseId || latest?.caseId === caseId ? latest : undefined;
  const active = job?.status === "queued" || job?.status === "running";
  const task = data?.cases.find((entry) => entry.id === job?.caseId);
  const visible = data?.runs.filter((run) => !caseId || run.caseId === caseId) ?? [];
  const scored = visible.filter((run) => run.protocol === VALIDATIONBENCH_PROTOCOL);
  const archived = visible.filter((run) => run.protocol === undefined);
  const reviewed = data?.cases.filter(
    (each) =>
      data.runs.some((run) => run.caseId === each.id) ||
      (latest?.status !== "completed" && latest?.caseId === each.id),
  );
  return (
    <PageContent className="pb-12">
      <PageHeader
        title="Results"
        className="mb-5"
        description="Compare F1, recall, and precision across reviewers."
      >
        {!!reviewed?.length && (
          <Select
            aria-label="Task"
            className="w-auto max-w-full"
            value={caseId}
            onChange={(e) => setCaseId(e.target.value)}
          >
            <option value="">All Tasks</option>
            {reviewed.map((each) => (
              <option key={each.id} value={each.id}>
                {caseLabel(each)}
              </option>
            ))}
          </Select>
        )}
      </PageHeader>
      <div className="space-y-5">
        {error && <Notice>{error}</Notice>}
        {statusError && <Notice>Could not check review status: {statusError}. Retrying…</Notice>}
        {active && <LiveReview job={job} task={task ? caseLabel(task) : "Code Review"} />}
        {job?.status === "failed" && <FailedReviewNotice job={job} />}
        {data?.runsTruncated && (
          <Notice tone="info">
            Only the 100 most recent attempts are shown. Scores cover these attempts, not the entire
            dataset.
          </Notice>
        )}
        {!data || (!jobs && !statusError && !scored.length) ? (
          !error && <p role="status">Loading results…</p>
        ) : (
          <>
            {scored.length ? (
              <ReviewResults runs={scored} cases={data.cases} />
            ) : active ? null : (
              <EmptyState
                title="No Current Results"
                action={
                  <Link className={buttonStyles.primary} to={`${pages}/run`}>
                    Open Run
                  </Link>
                }
              >
                Run a review on an approved task to see its F1, recall, and precision.
              </EmptyState>
            )}
            {!!archived.length && (
              <details className="panel text-sm">
                <summary className="cursor-pointer px-4 py-3 font-medium">
                  Archived Results ({archived.length})
                </summary>
                <div className="space-y-3 border-t border-border p-4">
                  <p className="text-muted-foreground">
                    These reviews used an older scoring method. They do not count toward current
                    results.
                  </p>
                  <ArchivedResults runs={archived} cases={data.cases} />
                </div>
              </details>
            )}
          </>
        )}
      </div>
    </PageContent>
  );
}

function LiveReview({ job, task }: { job: RunJob; task: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - Date.parse(job.createdAt)) / 1000));
  return (
    <section
      aria-label="Live Review"
      className="panel flex flex-wrap items-center gap-4 p-4 text-sm"
    >
      <div className="min-w-0 flex-1 basis-56 break-words">
        <h2 className="font-medium">{task}</h2>
        <div className="font-mono text-xs text-muted-foreground">{job.reviewer}</div>
      </div>
      <div role="status" className="flex items-center gap-2 text-brand">
        <span className="size-2 rounded-full bg-brand motion-safe:animate-pulse" />
        {job.progress && (
          <span>
            Task {job.progress.index} of {job.progress.total} ·{" "}
          </span>
        )}
        {job.status === "queued" ? "Queued" : "Running"}
      </div>
      <dl className="flex gap-4 tabular-nums">
        <div>
          <dt className="text-xs text-faint">Elapsed</dt>
          <dd>
            {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-faint">Measured Cost</dt>
          <dd>{job.knownCostUsd == null ? "—" : `$${job.knownCostUsd.toFixed(4)}`}</dd>
        </div>
      </dl>
    </section>
  );
}

export function FailedReviewNotice({ job }: { job: RunJob }) {
  const cost = (value: number) => `$${value.toFixed(4)}`;
  return (
    <Notice>
      {job.progress && (
        <>
          Batch stopped at task {job.progress.index} of {job.progress.total}.{" "}
        </>
      )}{" "}
      Review failed. {job.error || "The review could not be completed."}{" "}
      {typeof job.totalCostUsd === "number" ? (
        <>Total run cost: {cost(job.totalCostUsd)}.</>
      ) : (
        <>
          Total run cost: Unknown.
          {typeof job.knownCostUsd === "number" && (
            <> Known measured subtotal: {cost(job.knownCostUsd)}; additional charges may apply.</>
          )}
        </>
      )}
    </Notice>
  );
}
