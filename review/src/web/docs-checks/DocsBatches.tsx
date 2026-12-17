import { Layers } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import type { SuggestionJob } from "../../../../src/contracts/docs-suggestions";
import { repoPath, requestJson, type TaskItem } from "../api";
import { BatchHistory, BatchRow } from "../batches/BatchHistory";
import { BatchState } from "../batches/presentation";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { GhostBatches } from "../primitives/ghosts";
import { ListSkeleton } from "../primitives/LoadingSkeleton";
import {
  Button,
  buttonStyles,
  EmptyState,
  Notice,
  PageContent,
  PageHeader,
} from "../primitives/ui";
import { useOrg } from "../shell/SiteLayout";
import { useDocsData } from "./DocsLayout";

type Summary = Pick<
  SuggestionJob,
  "id" | "paths" | "fileCount" | "createdAt" | "status" | "taskRuns"
> & {
  count: number;
};
export const active = ({ status }: Pick<Summary, "status">) =>
  status === "queued" || status === "reading";
export function GenerateDocsBatch({
  pages,
  secondary = false,
}: {
  pages: string;
  secondary?: boolean;
}) {
  return (
    <Link
      className={secondary ? buttonStyles.secondary : buttonStyles.primary}
      to={`${pages}/batches/new`}
    >
      <Layers aria-hidden />
      Generate Batch
    </Link>
  );
}
export function DocsBatchState({
  job,
  tasks,
}: {
  job: Pick<Summary, "status" | "taskRuns">;
  tasks: TaskItem[];
}) {
  if (job.status !== "ready")
    return <BatchState phase={job.status === "reading" ? "discovering" : job.status} />;
  if (!job.taskRuns?.length) return <BatchState phase="discovering" label="Choose Tasks" />;
  if (tasks.some((t) => t.state === "needs_review"))
    return <BatchState phase="authoring" label="Needs Review" />;
  if (tasks.some((t) => t.state === "in_progress")) return <BatchState phase="authoring" />;
  return <BatchState phase={tasks.some((t) => t.state === "failed") ? "failed" : "complete"} />;
}
export function useAddress() {
  const { org } = useOrg();
  const { pages, label } = useEvaluationScope();
  return { pages, base: `${repoPath(org.login, label)}/docs-suggestions` };
}
export function DocsBatches() {
  const { base, pages } = useAddress();
  const [jobs, setJobs] = useState<Summary[]>();
  const [error, setError] = useState("");
  const data = useDocsData();
  const [revision, retry] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry restarts polling.
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    const refresh = async () => {
      clearTimeout(timer);
      try {
        const reply = await requestJson<{ jobs: Summary[] }>(base, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setJobs(reply.jobs);
        setError("");
        if (reply.jobs.some(active)) timer = window.setTimeout(refresh, 4000);
      } catch (cause) {
        if (!controller.signal.aborted) setError((cause as Error).message);
      }
    };
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      clearTimeout(timer);
      controller.abort();
      window.removeEventListener("focus", refresh);
    };
  }, [base, revision]);
  return (
    <PageContent>
      <PageHeader
        title="Batch Generation"
        description="Track task generation and revisit past batches."
      >
        <GenerateDocsBatch pages={pages} />
      </PageHeader>
      {(error || data.error) && (
        <Notice>
          {error || data.error}
          <Button
            onClick={() => {
              retry((n) => n + 1);
              data.reload();
            }}
          >
            Try Again
          </Button>
        </Notice>
      )}
      {!jobs && !error && <ListSkeleton label="Loading Batch Generation" />}
      {jobs?.length === 0 && (
        <EmptyState title="No Batches Yet" visual={<GhostBatches />}>
          Generate a batch to discover tasks in your docs.
        </EmptyState>
      )}
      {!!jobs?.length && (
        <BatchHistory>
          {jobs.map((job) => {
            const tasks = data.tasks.filter((t) => job.taskRuns?.includes(t.runId));
            const count = job.taskRuns?.length ?? 0;
            return (
              <BatchRow
                key={job.id}
                id={job.id}
                to={`${pages}/batches/${job.id}`}
                date={new Date(job.createdAt).toISOString()}
                detail={job.paths}
                status={
                  data.loaded || !count ? (
                    <DocsBatchState job={job} tasks={tasks} />
                  ) : (
                    <BatchState />
                  )
                }
                progress={
                  job.status === "ready"
                    ? `${job.count + count} Discovered / ${tasks.filter((t) => t.state === "accepted").length} Accepted`
                    : job.status === "failed"
                      ? "Retry Discovery"
                      : job.status === "reading"
                        ? "Reading Docs"
                        : "Waiting for Sandbox"
                }
              />
            );
          })}
        </BatchHistory>
      )}
    </PageContent>
  );
}
