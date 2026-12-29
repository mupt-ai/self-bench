import { ChevronRight, FolderGit2, Gauge } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import type { RunningJob } from "../../../../src/contracts/activity";
import { batchName, batchPath, batchPhaseLabels } from "../batches/presentation";
import { publicPagePath, repoPagePath } from "../paths";
import { buttonStyles, Notice, PageFrame, PageHeader } from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { useOrg } from "../shell/SiteLayout";
import type { Activity } from "../shell/useActivity";
import { taskPagePath } from "../task/review-queue";

const labels = {
  evaluation: "Evaluation",
  generation: "Batch Generation",
  task: "Task Generation",
  environment: "Environment Check",
  suggestions: "Docs Suggestions",
  review: "Code Review",
  dataset: "Review Dataset",
  import: "Benchmark Import",
  regrade: "Regrading",
  audit: "Task Audit",
  summary: "Model Summary",
  explanation: "Failure Explanation",
} satisfies Record<RunningJob["kind"], string>;

const stages = new Map([
  ["authoring", "Authoring"],
  ["reviewing", "Reviewing"],
  ["verifying", "Verifying"],
  ["queued", "Starting"],
]);

function jobType(job: RunningJob) {
  return job.kind === "task" && job.revision ? "Task Revision" : labels[job.kind];
}

function jobLink(job: RunningJob) {
  const repo = repoPagePath(job.name);
  const docs = `/docs-checks/${job.name}`;
  const review = `/code-review/${job.name}`;
  switch (job.kind) {
    case "generation":
      return {
        to: batchPath(job.name, job.id),
        detail: batchName(job.id),
        status: batchPhaseLabels[job.phase],
      };
    case "task":
      return {
        to: taskPagePath(job.docs ? docs : repo, job),
        detail: job.taskId,
        status: stages.get(job.stage) ?? job.stage,
      };
    case "suggestions":
      return { to: `${docs}/batches/${encodeURIComponent(job.jobId)}` };
    case "review":
      return { to: `${review}/run` };
    case "dataset":
      return { to: review };
    case "import":
      return { to: "/public", detail: "Importing Tasks" };
    case "environment":
      return {
        to: job.docs ? `${docs}/run` : `${repo}/environments`,
        detail: `${job.environment} · ${job.taskId}`,
      };
  }
  const base =
    job.scope === "public"
      ? publicPagePath(job.name)
      : job.scope === "group"
        ? `/groups/${job.slug}`
        : job.scope === "docs"
          ? docs
          : repo;
  const run = job.kind === "evaluation" ? job.id : job.runId;
  return {
    to: `${base}/results${run ? `?run=${encodeURIComponent(run)}` : ""}`,
    detail: job.kind === "evaluation" ? job.model : job.detail,
  };
}

export function RunningNowPage() {
  const { activity, org } = useOrg();
  useDocumentTitle(`Running Now · ${org.login} · SelfBench`);
  return <RunningNow key={org.login} activity={activity} />;
}

const columns =
  "grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 px-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)_minmax(0,1fr)_10rem_1rem]";

export function RunningNow({ activity }: { activity: Activity }) {
  const jobs = activity && activity !== "error" ? activity.jobs : undefined;
  const [filter, setFilter] = useState<string>("All");
  const counts = new Map<string, number>();
  for (const job of jobs ?? []) {
    const type = jobType(job);
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  const selected = counts.has(filter) ? filter : "All";
  const incomplete = activity && activity !== "error" && activity.incomplete;
  const active = Array.isArray(jobs)
    ? jobs.reduce((total, job) => total + (job.kind === "evaluation" ? job.active : 0), 0)
    : 0;
  return (
    <PageFrame>
      <PageHeader
        title="Running Now"
        description={
          Array.isArray(jobs) && jobs.length
            ? `${jobs.length} ${jobs.length === 1 ? "job" : "jobs"}${active ? ` · ${active} active ${active === 1 ? "trial" : "trials"}` : ""}`
            : undefined
        }
      />
      {incomplete && (
        <Notice className="mb-4">
          Some background jobs couldn’t be checked. Retrying in 5 seconds.
        </Notice>
      )}
      {activity === "error" ? (
        <Notice>Couldn’t load activity. Retrying in 5 seconds.</Notice>
      ) : !jobs ? (
        <p role="status">Checking activity…</p>
      ) : !jobs.length ? (
        incomplete ? null : (
          <section className="flex flex-col items-center gap-5 border border-border px-4 py-12 text-center sm:py-16">
            <div>
              <h2 className="font-medium">No Active Jobs</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Start a run from a repository or benchmark to follow its progress here.
              </p>
            </div>
            <div className="flex flex-wrap justify-center gap-2">
              <Link className={buttonStyles.secondary} to="/repos">
                <FolderGit2 aria-hidden="true" />
                Repositories
              </Link>
              <Link className={buttonStyles.secondary} to="/public">
                <Gauge aria-hidden="true" />
                Harbor Benchmarks
              </Link>
            </div>
          </section>
        )
      ) : (
        <>
          {counts.size > 1 && (
            <fieldset className="mb-4 flex flex-wrap gap-1.5" aria-label="Filter by Job Type">
              {[["All", jobs.length] as const, ...counts.entries()].map(([label, count]) => (
                <button
                  key={label}
                  type="button"
                  aria-pressed={selected === label}
                  onClick={() => setFilter(label)}
                  className="rounded-md border border-border px-2.5 py-1 text-xs text-muted-foreground hover:bg-muted aria-pressed:border-brand/40 aria-pressed:bg-brand/10 aria-pressed:text-brand"
                >
                  {label} <span className="ml-1 tabular-nums">{count}</span>
                </button>
              ))}
            </fieldset>
          )}
          <div className="border border-border">
            <div
              aria-hidden="true"
              className={`${columns} hidden border-b border-border bg-muted/30 py-2 text-xs font-medium text-faint lg:grid`}
            >
              <span>Benchmark</span>
              <span>Job Type</span>
              <span>Details</span>
              <span>Progress</span>
            </div>
            <ul className="divide-y divide-border">
              {jobs
                .filter((job) => selected === "All" || jobType(job) === selected)
                .map((job) => {
                  const { to, detail, status } = jobLink(job);
                  return (
                    <li key={`${job.kind}:${job.name}:${job.id}`}>
                      <Link
                        to={to}
                        className={`${columns} grid group py-4 transition-colors hover:bg-muted/40`}
                      >
                        <span className="font-medium [overflow-wrap:anywhere] group-hover:text-brand">
                          {job.name}
                        </span>
                        <span className="text-sm">{jobType(job)}</span>
                        <span className="col-span-2 text-sm text-muted-foreground [overflow-wrap:anywhere] lg:col-span-1">
                          {detail ?? <span className="hidden lg:inline">—</span>}
                        </span>
                        {job.kind === "evaluation" ? (
                          <span className="grid gap-1.5 text-xs text-muted-foreground tabular-nums">
                            <span>
                              <span className="font-medium text-brand">{job.active} active</span> ·{" "}
                              {job.done}/{job.total} done
                            </span>
                            <span className="h-1 overflow-hidden rounded-full bg-muted">
                              <span
                                className="block h-full bg-brand"
                                style={{ width: `${(100 * job.done) / job.total}%` }}
                              />
                            </span>
                          </span>
                        ) : (
                          <span className="text-xs font-medium text-brand [overflow-wrap:anywhere]">
                            {status || "Running"}
                          </span>
                        )}
                        <ChevronRight
                          aria-hidden="true"
                          className="col-start-2 row-start-1 size-4 justify-self-end text-faint group-hover:text-brand lg:col-start-5"
                        />
                      </Link>
                    </li>
                  );
                })}
            </ul>
          </div>
        </>
      )}
    </PageFrame>
  );
}
