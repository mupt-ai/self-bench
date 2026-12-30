import type { Client } from "@temporalio/client";
import type { ActivityFeed } from "../contracts/activity.js";
import { runningJobs } from "../db/activity.js";
import type { Database } from "../db/client.js";
import type { LiveWorkflow } from "../db/workflow-activity.js";
import { datasetPhase } from "../workflows/code-review/generate-dataset.js";

// Ask visibility for the job types we display, not thousands of solver trials or discovery shards.
const types = [
  "EvaluationRun",
  "Author",
  "Batch",
  "DocsSuggestions",
  "ValidationBenchDataset",
  "BenchmarkAdd",
  "Regrade",
  "TaskAudit",
  "ModelSummary",
  "FailedTrial",
];
const query = `ExecutionStatus = 'Running' AND WorkflowType IN (${types.map((type) => `'selfBench${type}Workflow'`).join(", ")})`;
export type ActivitySource = () => Promise<{ workflows: LiveWorkflow[]; incomplete: boolean }>;

/** One short-lived visibility scan per API process. Only the database decides which rows a viewer sees. */
export function activitySource(client: Client): ActivitySource {
  let cached: ReturnType<ActivitySource> | undefined;
  let until = 0;
  async function scan() {
    const workflows: LiveWorkflow[] = [];
    let incomplete = false;
    try {
      await client.connection.withDeadline(Date.now() + 1500, async () => {
        const datasets: Promise<void>[] = [];
        for await (const info of client.workflow.list({ query })) {
          if (info.type === "selfBenchAuthorWorkflow" && info.parentExecution) continue;
          const item = {
            type: info.type,
            id: info.workflowId,
            started: info.startTime,
            ...(info.type === "selfBenchDocsSuggestionsWorkflow" && {
              repoId: info.memo?.repoId,
              jobId: info.memo?.jobId,
            }),
            ...(info.type === "selfBenchEvaluationRunWorkflow" && {
              model: info.memo?.model,
              trials: info.memo?.trials,
            }),
          };
          if (info.type === "selfBenchValidationBenchDatasetWorkflow") {
            // A dataset may wait for a human decision for days without doing any work.
            datasets.push(
              client.workflow
                .getHandle(info.workflowId, info.runId)
                .query(datasetPhase)
                .then(
                  ({ phase }) => {
                    if (phase !== "awaiting" && phase !== "closed") workflows.push(item);
                  },
                  () => {
                    incomplete = true;
                  },
                ),
            );
          } else workflows.push(item);
        }
        await Promise.all(datasets);
      });
    } catch {
      incomplete = true;
    }
    return { workflows: workflows.slice(), incomplete };
  }
  return () => {
    if (!cached || Date.now() >= until) {
      until = Date.now() + 3000;
      cached = scan();
    }
    return cached;
  };
}

export async function workspaceActivity(
  db: Database,
  source: ActivitySource,
  orgId: number,
  userId: number,
  groups: boolean,
): Promise<ActivityFeed> {
  const { workflows, incomplete } = await source();
  return { jobs: await runningJobs(db, orgId, userId, groups, workflows), incomplete };
}
