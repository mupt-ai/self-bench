import { ArrowRight } from "lucide-react";
import { Link } from "react-router";
import { selectionLabel } from "../../../src/contracts/docs-checks";
import type { SuggestionJob } from "../../../src/contracts/docs-suggestions";
import { requestJson, type TaskItem } from "../../shared/api/client";
import { buttonStyles } from "../../shared/ui/ui";
import { type BatchSource, type BatchView, batchSource } from "../batches/source";
import { queueState, taskPagePath } from "../task/review-queue";
import { STATE_LABEL } from "../task/state";
import { DocsDiscovery } from "./DocsDiscovery";

/** A discovery job as History lists it: enough to say how the batch stands. */
type Summary = Pick<SuggestionJob, "id" | "paths" | "createdAt" | "status" | "taskRuns"> & {
  /** Discovered tasks not yet sent to be generated. */
  count: number;
};
/** The dataset's tasks, and whether they could be read. */
interface Dataset {
  tasks: readonly TaskItem[];
  loaded: boolean;
  error: string;
}

const tones = {
  in_progress: "running",
  needs_review: "running",
  accepted: "success",
  failed: "failure",
} as const satisfies Partial<Record<TaskItem["state"], "running" | "success" | "failure">>;

/** How a batch stands: discovery first, then the tasks chosen from it. */
export function docsBatchState(
  job: Pick<Summary, "status" | "taskRuns">,
  tasks: readonly Pick<TaskItem, "runId" | "state">[],
  data: Pick<Dataset, "loaded" | "error">,
): Pick<BatchView, "phase" | "phaseLabel"> {
  if (job.status !== "ready")
    return { phase: job.status === "reading" ? "discovering" : job.status };
  if (!job.taskRuns?.length) return { phase: "discovering", phaseLabel: "Choose Tasks" };
  if (data.error) return { phase: "blocked", phaseLabel: "Status Unavailable" };
  if (!data.loaded) return {};
  const current = new Set(tasks.map((task) => task.runId));
  if (job.taskRuns.some((id) => !current.has(id)))
    return { phase: "blocked", phaseLabel: tasks.length ? "Tasks Missing" : "Tasks Removed" };
  if (tasks.some((task) => task.state === "needs_review"))
    return { phase: "authoring", phaseLabel: "Needs Review" };
  if (tasks.some((task) => task.state === "in_progress")) return { phase: "authoring" };
  return { phase: tasks.some((task) => task.state === "failed") ? "failed" : "complete" };
}

/**
 * A repository's Documentation Review batches: a sandbox reads the chosen docs and proposes
 * tasks, and the ones a person picks are generated.
 */
export function docsBatches({
  base,
  pages,
  label,
  search,
  data,
}: {
  /** The repository's docs-suggestions API. */
  base: string;
  pages: string;
  label: string;
  /** The Dataset's filters, kept on links back to it. */
  search: string;
  data: Dataset;
}): BatchSource {
  return batchSource<Summary>({
    key: `docs:${base}`,
    label,
    dataset: pages,
    history: `${pages}/batches`,
    batch: (id) => `${pages}/batches/${id}`,
    emptyHistory: "Generate a batch to discover tasks in your docs.",
    list: async () =>
      (await requestJson<{ jobs: Summary[] }>(base)).jobs.map((status) => ({
        id: status.id,
        startedAt: new Date(status.createdAt).toISOString(),
        status,
      })),
    async status(id) {
      const job = await requestJson<SuggestionJob>(`${base}/${id}`);
      return {
        ...job,
        paths: selectionLabel(job.paths),
        count: job.suggestions.length - job.submitted.length,
      };
    },
    active: (job) => job.status === "queued" || job.status === "reading",
    view(entry, job) {
      if (!job) return { summary: [], detail: "" };
      const runs = job.taskRuns ?? [];
      const tasks = data.tasks.filter((task) => runs.includes(task.runId));
      const count = (state: TaskItem["state"]) => tasks.filter((t) => t.state === state).length;
      const review = tasks.filter((task) => task.state === "needs_review");
      const back = `${pages}/batches/${entry.id}${search}`;
      const discovered = job.count + runs.length;
      return {
        ...docsBatchState(job, tasks, data),
        summary:
          job.status === "ready"
            ? [`${discovered} Discovered`, `${count("accepted")} Accepted`]
            : [
                job.status === "failed"
                  ? "Retry Discovery"
                  : job.status === "reading"
                    ? "Reading Docs"
                    : "Waiting for Sandbox",
              ],
        detail: job.paths,
        description: job.paths,
        actions: review[0] && (
          <Link
            className={buttonStyles.primary}
            to={taskPagePath(pages, review[0])}
            state={queueState(review, back, "Batch")}
          >
            Review Tasks
            <ArrowRight aria-hidden />
          </Link>
        ),
        ...(runs.length > 0 && {
          progress: {
            discovered: `${discovered} Candidates Discovered`,
            metrics: [
              ["In Progress", count("in_progress"), "text-warning"],
              ["Needs Review", review.length, "text-warning"],
              ["Accepted", count("accepted"), "text-success"],
              ["Failed", count("failed"), "text-destructive"],
            ],
          },
          tasks: {
            rows: tasks.map((task) => ({
              key: task.runId,
              title: task.title || task.taskId,
              mono: !task.title,
              to: taskPagePath(pages, task),
              task: { runId: task.runId, taskId: task.taskId },
              difficulty: task.difficulty,
              result: STATE_LABEL[task.state],
              tone: tones[task.state as keyof typeof tones],
            })),
            empty: data.error
              ? { title: "Tasks Unavailable", body: data.error }
              : data.loaded
                ? {
                    title: "Tasks Removed",
                    body: "The tasks generated from this batch are no longer in the dataset.",
                  }
                : { title: "Loading Tasks", body: "Reading this batch's tasks.", pending: true },
          },
        }),
        sections: <DocsDiscovery key={entry.id} url={`${base}/${entry.id}`} />,
      };
    },
  });
}
