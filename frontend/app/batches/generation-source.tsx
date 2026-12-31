import { Notice } from "../../shared/ui/ui";
import { GenerationCost } from "../generation/GenerationCost";
import { repoPagePath } from "../paths";
import { taskPath } from "../task/review-queue";
import { taskTitle } from "../task/task-title";
import {
  type BatchRepoId,
  type BatchStatus,
  batchIsTerminal,
  cancelBatch,
  fetchBatch,
  listBatches,
} from "./batch-api";
import { CancelBatch } from "./CancelBatch";
import { Discovery } from "./Discovery";
import { batchPath } from "./presentation";
import { type BatchSource, type BatchTaskRow, batchSource } from "./source";
import {
  activityCounts,
  activityLabels,
  repeatedFailure,
  retryDetail,
  type TaskActivity,
  taskActivity,
} from "./task-activity";

const stages = {
  queued: "Not Started",
  authoring: "Authoring",
  verifying: "Verifying",
  reviewing: "Reviewing",
  infrastructure_failed: "Failed",
  rejected: "Rejected",
  accepted: "Verified",
};
const order: TaskActivity[] = [
  "running",
  "queued",
  "unknown",
  "infrastructure_failed",
  "rejected",
  "stopped",
  "accepted",
];
const tones: Partial<Record<TaskActivity, BatchTaskRow["tone"]>> = {
  running: "running",
  accepted: "success",
  infrastructure_failed: "failure",
};

function taskRows(fullName: string, status: BatchStatus): BatchTaskRow[] {
  return [...(status.tasks ?? [])]
    .sort((a, b) => order.indexOf(taskActivity(status, a)) - order.indexOf(taskActivity(status, b)))
    .map((task) => {
      const activity = taskActivity(status, task);
      const retry = retryDetail(status, task);
      const ref = { runId: status.runId, taskId: task.taskId };
      return {
        key: task.candidateId,
        title: taskTitle({ taskId: task.candidateId }),
        mono: true,
        ...(task.reason ? { note: task.reason } : {}),
        ...(retry ? { error: retry.length > 160 ? `${retry.slice(0, 160)}…` : retry } : {}),
        to: taskPath(fullName, ref),
        task: ref,
        difficulty: task.difficulty,
        stage: `${stages[task.status]}${task.round !== undefined ? ` · Round ${task.round}` : ""}`,
        result: activityLabels[activity],
        tone: tones[activity],
      };
    });
}

/** A repository's Code Generation batches: discovery shards, then one authored task per candidate. */
export function generationBatches(repoId: BatchRepoId): BatchSource {
  const { fullName } = repoId;
  return batchSource<BatchStatus>({
    key: `generation:${repoId.org}/${fullName}`,
    label: fullName,
    dataset: repoPagePath(fullName),
    history: batchPath(fullName),
    batch: (id) => batchPath(fullName, id),
    emptyHistory: "Generate a batch to create tasks from repository changes.",
    list: async () =>
      (await listBatches(repoId)).batches.map((run) => ({
        id: run.runId,
        startedAt: run.attachedAt,
        startedBy: run.attachedBy,
      })),
    status: (id) => fetchBatch(repoId, id),
    active: (status) => !batchIsTerminal(status.phase),
    view(entry, status, refresh) {
      const detail = entry.startedBy ?? "";
      const description = `Started by ${detail}`;
      if (!status) return { summary: [], detail, description };
      const terminal = batchIsTerminal(status.phase);
      const counts = activityCounts(status);
      const listed = <T,>(value: T) => (status.tasks ? value : undefined);
      const repeated = repeatedFailure(status);
      return {
        phase: status.phase,
        summary: [`${status.discovered ?? "—"} Discovered`, `${status.accepted ?? "—"} Verified`],
        detail,
        description,
        actions: (
          <>
            <GenerationCost cost={status.cost} />
            {!terminal && (
              <CancelBatch
                key={entry.id}
                cancel={() => cancelBatch(repoId, entry.id)}
                onCancelled={refresh}
              />
            )}
          </>
        ),
        notices: repeated && (
          <Notice className="mb-4 flex-col items-start gap-1" aria-label="Repeated Task Failure">
            <span className="font-medium">{repeated.count} tasks are retrying the same error</span>
            <span className="min-w-0 break-words text-xs">{repeated.failure}</span>
          </Notice>
        ),
        progress: {
          discovered: `${status.discovered ?? "—"} Candidates Discovered`,
          metrics: [
            ["Verified", status.accepted, "text-success"],
            ...(terminal
              ? [["Stopped", listed(counts.stopped), ""] as const]
              : [
                  ["Running", listed(counts.running), "text-warning"] as const,
                  ["Queued", listed(counts.queued), ""] as const,
                ]),
            ["Rejected", status.rejected, ""],
            ["Failed", listed(counts.infrastructure_failed), "text-destructive"],
          ],
        },
        sections: <Discovery repoId={repoId} status={status} />,
        tasks: {
          rows: taskRows(fullName, status),
          empty: !status.tasks
            ? {
                title: "Task Details Unavailable",
                body: "Any saved tasks are available in the dataset.",
              }
            : terminal
              ? {
                  title: "No Tasks Generated",
                  body: "There are no tasks to review from this batch.",
                }
              : {
                  title: "No Tasks Yet",
                  body: "Tasks will appear here as generation progresses.",
                  pending: true,
                },
        },
      };
    },
  });
}
