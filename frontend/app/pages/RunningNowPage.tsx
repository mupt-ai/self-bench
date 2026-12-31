import { ChevronRight, FolderGit2, Gauge } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import { jobType, type RunningJob } from "../../../src/contracts/activity";
import {
  buttonStyles,
  DataTable,
  EmptyState,
  Notice,
  PageFrame,
  PageHeader,
} from "../../shared/ui/ui";
import { batchName, batchPath, batchPhaseLabels } from "../batches/presentation";
import { GhostChart } from "../evaluation/GhostChart";
import { RunStateCircle } from "../evaluation/ResultsMarks";
import { publicPagePath, repoPagePath } from "../paths";
import { ListSkeleton } from "../primitives/LoadingSkeleton";
import { PageTabs } from "../primitives/PageTabs";
import { useDocumentTitle } from "../session";
import { useOrg } from "../shell/SiteLayout";
import type { Activity } from "../shell/useActivity";
import { taskPagePath } from "../task/review-queue";
import { EvaluationProgress } from "./EvaluationProgress";

const stages = new Map([
  ["authoring", "Authoring"],
  ["reviewing", "Reviewing"],
  ["verifying", "Verifying"],
  ["queued", "Starting"],
]);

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
      return { to: `${review}/batches/${encodeURIComponent(job.jobId)}` };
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

const sections = {
  all: "All",
  evaluation: "Evaluations",
  generation: "Generation",
  review: "Code Review",
  analysis: "Analysis",
  setup: "Setup",
};

const sectionFor = {
  evaluation: "evaluation",
  task: "generation",
  generation: "generation",
  suggestions: "generation",
  review: "review",
  dataset: "review",
  regrade: "analysis",
  audit: "analysis",
  explanation: "analysis",
  summary: "analysis",
  environment: "setup",
  import: "setup",
} satisfies Record<RunningJob["kind"], keyof typeof sections>;

function ActivityTable({ jobs }: { jobs: RunningJob[] }) {
  const [params] = useSearchParams();
  const requested = params.get("view");
  const tabs = Object.entries(sections).map(([key, label]) => ({
    key,
    label,
    rows: key === "all" ? jobs : jobs.filter((job) => sectionFor[job.kind] === key),
  }));
  const current = tabs.find((tab) => tab.key === requested);
  const selected = current?.key ?? "all";
  const visible = current?.rows ?? jobs;
  return (
    <>
      <PageTabs className="mb-5" aria-label="Filter by Job Type">
        {tabs
          .filter((tab) => tab.rows.length || tab.key === selected)
          .map(({ key, label, rows }) => (
            <Link
              key={key}
              to={{ search: key === "all" ? "" : `?view=${key}` }}
              aria-current={key === selected ? "page" : undefined}
            >
              {label}
              <span className="text-xs text-faint tabular-nums">{rows.length}</span>
            </Link>
          ))}
      </PageTabs>
      {!visible.length ? (
        <p className="panel px-4 py-3 text-sm text-muted-foreground">
          No jobs to show in this view.{" "}
          <Link className="underline" to={{ search: "" }}>
            Show All Jobs
          </Link>
        </p>
      ) : (
        <DataTable
          density="compact"
          className="md:min-w-[43rem] [&_tbody_tr:hover]:bg-accent"
          aria-label="Running Jobs"
        >
          <colgroup>
            <col />
            <col className="max-md:hidden md:w-40" />
            <col className="max-md:hidden" />
            <col className="w-36 md:w-44" />
            <col className="max-md:hidden md:w-10" />
          </colgroup>
          <thead>
            <tr>
              <th scope="col">Benchmark</th>
              <th className="max-md:hidden" scope="col">
                Job Type
              </th>
              <th className="max-md:hidden" scope="col">
                Details
              </th>
              <th scope="col">Progress</th>
              <th className="max-md:hidden" scope="col">
                <span className="sr-only">Open</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {visible.map((job) => {
              const { to, detail, status } = jobLink(job);
              const reason = job.kind === "evaluation" ? job.reason : undefined;
              return (
                <tr
                  key={`${job.kind}:${job.name}:${job.id}`}
                  className="group relative transition-colors focus-within:bg-accent"
                >
                  <td className="whitespace-normal! [overflow-wrap:anywhere]">
                    <Link
                      className="font-medium group-hover:text-brand after:absolute after:inset-0"
                      to={to}
                    >
                      {job.name}
                      <span className="block text-xs font-normal text-muted-foreground md:sr-only">
                        {jobType(job)}
                        {detail && ` · ${detail}`}
                        {reason && <span className="mt-0.5 line-clamp-2 md:hidden">{reason}</span>}
                      </span>
                    </Link>
                  </td>
                  <td className="max-md:hidden">{jobType(job)}</td>
                  <td className="max-md:hidden whitespace-normal! text-muted-foreground [overflow-wrap:anywhere]">
                    {detail ?? "—"}
                    {reason && (
                      <span className="mt-0.5 line-clamp-2 text-xs" title={reason}>
                        {reason}
                      </span>
                    )}
                  </td>
                  <td className="whitespace-normal!">
                    {job.kind === "evaluation" ? (
                      <EvaluationProgress job={job} />
                    ) : status ? (
                      <span className="text-xs font-medium">{status}</span>
                    ) : (
                      <RunStateCircle state="running" />
                    )}
                  </td>
                  <td className="max-md:hidden">
                    <ChevronRight
                      aria-hidden="true"
                      className="size-4 text-faint group-hover:text-brand"
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </DataTable>
      )}
    </>
  );
}

export function RunningNow({ activity }: { activity: Activity }) {
  const jobs = activity && activity !== "error" ? activity.jobs : undefined;
  const incomplete = activity && activity !== "error" && activity.incomplete;
  const active = Array.isArray(jobs)
    ? jobs.reduce((total, job) => total + (job.kind === "evaluation" ? job.active : 0), 0)
    : 0;
  const blocked = Array.isArray(jobs)
    ? jobs.filter((job) => job.kind === "evaluation" && job.state === "blocked").length
    : 0;
  return (
    <PageFrame>
      <PageHeader
        title="Running Now"
        description={
          Array.isArray(jobs) && jobs.length
            ? `${jobs.length} ${jobs.length === 1 ? "job" : "jobs"}${active ? ` · ${active} active ${active === 1 ? "trial" : "trials"}` : ""}${blocked ? ` · ${blocked} blocked` : ""}`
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
        <ListSkeleton label="Checking activity…" />
      ) : jobs.length ? (
        <ActivityTable jobs={jobs} />
      ) : incomplete ? null : (
        <EmptyState
          title="No Active Jobs"
          visual={<GhostChart />}
          action={
            <>
              <Link className={buttonStyles.primary} to="/repos">
                <FolderGit2 aria-hidden="true" />
                Repositories
              </Link>
              <Link className={buttonStyles.secondary} to="/public">
                <Gauge aria-hidden="true" />
                Harbor Benchmarks
              </Link>
            </>
          }
        >
          Start a run or generate tasks to follow their progress here.
        </EmptyState>
      )}
    </PageFrame>
  );
}
