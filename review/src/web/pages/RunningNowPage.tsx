import { ChevronRight, FolderGit2, Gauge } from "lucide-react";
import { Link } from "react-router";
import type { RunningJob } from "../../../../src/contracts/activity";
import { batchName, batchPath, batchPhaseLabels } from "../batches/presentation";
import { publicPagePath, repoPagePath } from "../paths";
import { buttonStyles, Notice, PageFrame, PageHeader } from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { useOrg } from "../shell/SiteLayout";
import type { Activity } from "../shell/useActivity";

function jobLink(job: RunningJob) {
  if (job.kind === "generation")
    return {
      to: batchPath(job.name, job.id),
      detail: `${batchPhaseLabels[job.phase]} · ${batchName(job.id)}`,
    };
  if (job.kind === "review") return { to: `/code-review/${job.name}/run`, detail: "Code Review" };
  const base =
    job.scope === "public"
      ? publicPagePath(job.name)
      : job.scope === "group"
        ? `/groups/${job.slug}`
        : job.scope === "docs"
          ? `/docs-checks/${job.name}`
          : repoPagePath(job.name);
  return {
    to: `${base}/results?run=${encodeURIComponent(job.id)}`,
    detail: `${job.scope === "docs" ? "Docs · " : ""}${job.model}`,
  };
}

export function RunningNowPage() {
  const { activity, org } = useOrg();
  useDocumentTitle(`Running Now · ${org.login} · SelfBench`);
  return <RunningNow activity={activity} />;
}

const columns =
  "grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 px-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)_6rem_9rem_1rem]";

export function RunningNow({ activity }: { activity: Activity }) {
  const jobs = activity && activity !== "error" ? activity.jobs : undefined;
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
            ? `${jobs.length} ${jobs.length === 1 ? "job" : "jobs"} · ${active} active ${active === 1 ? "trial" : "trials"}`
            : undefined
        }
      />
      {incomplete && (
        <Notice className="mb-4">
          Some generation batches couldn’t be checked. Retrying in 5 seconds.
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
        <div className="border border-border">
          <div
            aria-hidden="true"
            className={`${columns} hidden border-b border-border bg-muted/30 py-2 text-xs font-medium text-faint lg:grid`}
          >
            <span>Benchmark</span>
            <span>Model or Activity</span>
            <span className="text-right">Active Trials</span>
            <span>Progress</span>
          </div>
          <ul className="divide-y divide-border">
            {jobs.map((job) => {
              const { to, detail } = jobLink(job);
              return (
                <li key={`${job.kind}:${job.name}:${job.id}`}>
                  <Link
                    to={to}
                    className={`${columns} grid group py-4 transition-colors hover:bg-muted/40`}
                  >
                    <span className="font-medium [overflow-wrap:anywhere] group-hover:text-brand">
                      {job.name}
                    </span>
                    <span className="col-span-2 text-sm text-muted-foreground [overflow-wrap:anywhere] lg:col-span-1">
                      {detail}
                    </span>
                    {job.kind === "evaluation" ? (
                      <>
                        <span className="font-medium text-brand tabular-nums lg:text-right">
                          {job.active}
                          <span className="lg:sr-only">
                            {" "}
                            active {job.active === 1 ? "trial" : "trials"}
                          </span>
                        </span>
                        <span className="grid gap-1.5 text-xs text-muted-foreground tabular-nums">
                          {job.done}/{job.total} done
                          <span className="h-1 overflow-hidden rounded-full bg-muted">
                            <span
                              className="block h-full bg-brand"
                              style={{ width: `${(100 * job.done) / job.total}%` }}
                            />
                          </span>
                        </span>
                      </>
                    ) : (
                      <>
                        <span className="hidden text-right text-faint lg:block">—</span>
                        <span className="hidden text-xs text-brand lg:block">Running</span>
                      </>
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
      )}
    </PageFrame>
  );
}
