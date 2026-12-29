import { type Client, WorkflowExecutionAlreadyStartedError } from "@temporalio/client";
import { WorkflowIdReusePolicy } from "@temporalio/common";
import { like } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { evaluationRecords } from "../../db/schema.js";
import { selfBenchAuthorWorkflow } from "../../workflows/coding/author-task.js";
import { selfBenchDocsSuggestionsWorkflow } from "../../workflows/coding/suggest-docs-tasks.js";
import type { WorkflowStarter } from "../tasks/start.js";
import { type Attempt, jobPrefix } from "./store.js";

export function suggestionClient(db: Database, client: Client, taskQueue: string) {
  const startTask: WorkflowStarter = async (workflowId, input) => {
    try {
      await client.workflow.start(selfBenchAuthorWorkflow, {
        workflowId,
        taskQueue,
        args: [input],
        workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
      });
    } catch (error) {
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
    }
  };
  return {
    startTask,
    async list(orgId: number, repoId: number) {
      const prefix = jobPrefix(orgId, repoId);
      const rows = await db
        .select({ path: evaluationRecords.path })
        .from(evaluationRecords)
        .where(like(evaluationRecords.path, `${prefix}%`));
      return rows.map(({ path }) => path.slice(prefix.length));
    },
    async start(key: Attempt) {
      try {
        await client.workflow.start(selfBenchDocsSuggestionsWorkflow, {
          workflowId: key.runId,
          memo: { repoId: key.repoId, jobId: key.id },
          taskQueue,
          args: [key],
          workflowExecutionTimeout: "30 minutes",
          workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
        });
      } catch (error) {
        if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
      }
    },
  };
}
