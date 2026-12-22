import { randomUUID } from "node:crypto";
import {
  type Client,
  WorkflowExecutionAlreadyStartedError,
  WorkflowNotFoundError,
} from "@temporalio/client";
import type { Vault } from "../../db/vault.js";
import { selfBenchReviewRegressionWorkflow } from "../../workflows/code-review/replay-regression.js";
import { type Job, type Key, regressionJob, workflowId } from "./job.js";

export function regressionClient(client: Client, taskQueue: string, vault: Vault) {
  return {
    async start(owner: Omit<Key, "id">, request: Omit<Job, "expires" | "verified" | "plan">) {
      const key = { ...owner, id: randomUUID() };
      const store = regressionJob(vault, key);
      // Up to 20 serial PRs, each with two 5-minute trace attempts and a
      // 24-minute replay. Allow a day including queues, then another day of
      // vault headroom so the last publication cannot race record expiry.
      const day = 24 * 60 * 60 * 1000;
      await store.write({ ...request, expires: Date.now() + 2 * day, verified: [] });
      try {
        await client.workflow.start(selfBenchReviewRegressionWorkflow, {
          workflowId: workflowId(owner.orgId, owner.repoId),
          taskQueue,
          args: [key],
          workflowExecutionTimeout: day,
        });
        return true;
      } catch (error) {
        if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
        await store.destroy();
        return false;
      }
    },
    async status(orgId: number, repoId: number) {
      const id = workflowId(orgId, repoId);
      try {
        const { status, runId } = await client.workflow.getHandle(id).describe();
        if (status.name !== "COMPLETED") return { status: status.name };
        const result = await client.workflow
          .getHandle<typeof selfBenchReviewRegressionWorkflow>(id, runId)
          .result();
        return { status: status.name, ...result };
      } catch (e) {
        if (e instanceof WorkflowNotFoundError) return { status: "IDLE" };
        throw e;
      }
    },
  };
}
