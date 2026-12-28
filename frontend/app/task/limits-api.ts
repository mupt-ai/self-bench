import {
  MAX_LIMIT_READS,
  type TaskLimitChanges,
  type TaskLimitsReply,
  type TaskLimitsResult,
} from "../../../src/contracts/task-limits";
import { requestJson } from "../../shared/api/client";

type Ref = { runId: string; taskId: string };
const path = (org: string, fullName: string) =>
  `/api/orgs/${encodeURIComponent(org)}/repos/${fullName}/task-limits`;

export async function fetchLimits(org: string, fullName: string, tasks: readonly Ref[]) {
  const replies: TaskLimitsReply[] = [];
  for (let at = 0; at < tasks.length; at += MAX_LIMIT_READS) {
    const query = new URLSearchParams(
      tasks
        .slice(at, at + MAX_LIMIT_READS)
        .map(({ runId, taskId }) => ["task", `${runId}/${taskId}`]),
    );
    const reply = await requestJson<{ tasks: TaskLimitsReply[] }>(
      `${path(org, fullName)}?${query}`,
    );
    replies.push(...reply.tasks);
  }
  return replies;
}

export async function saveLimits(
  org: string,
  fullName: string,
  tasks: readonly Ref[],
  limits: TaskLimitChanges,
) {
  const reply = await requestJson<{ tasks: TaskLimitsResult[] }>(path(org, fullName), {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      tasks: tasks.map(({ runId, taskId }) => ({ runId, taskId })),
      limits,
    }),
  });
  return reply.tasks;
}
