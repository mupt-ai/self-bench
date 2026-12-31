import { randomUUID } from "node:crypto";
import {
  type Client,
  WorkflowExecutionAlreadyStartedError,
  WorkflowNotFoundError,
} from "@temporalio/client";
import {
  type ReviewBatch,
  reviewBatchFinished,
  reviewBatchWorkflowId,
} from "../../code-review/batch.js";
import type { Database } from "../../db/client.js";
import type { Member } from "../../db/member-records.js";
import type { Vault } from "../../db/vault.js";
import { selfBenchReviewBatchWorkflow } from "../../workflows/code-review/generate-dataset.js";
import { reviewBatches, reviewBatchIds } from "./batches.js";
import { DATASET_TTL_MS, datasetJob } from "./job.js";
import type { DatasetKey, DatasetScope } from "./types.js";

/** A batch that has only just been accepted may not have a workflow to find yet. */
const STARTING_MS = 60_000;

type Repo = Pick<Member, "orgId"> & { repoId: number };

/**
 * The API's side of Code Review batches: starts the repository's batch, reads every batch it has
 * had, and cancels the running one. The record names pull requests and tasks only, so the whole
 * workspace may read it; the scope and candidates stay in the starter's private records.
 */
export function reviewBatchClient(db: Database, client: Client, taskQueue: string, vault: Vault) {
  const handle = ({ orgId, repoId }: Repo) =>
    client.workflow.getHandle(reviewBatchWorkflowId(orgId, repoId));
  /** The batch the repository's workflow is running now. */
  async function running(repo: Repo): Promise<string | undefined> {
    try {
      const { status, memo } = await handle(repo).describe();
      return status.name === "RUNNING" && typeof memo?.batch === "string" ? memo.batch : undefined;
    } catch (error) {
      if (error instanceof WorkflowNotFoundError) return undefined;
      throw error;
    }
  }
  /** A batch whose workflow is gone without reporting an end stopped: terminated or timed out. */
  async function settled(
    repo: Repo,
    batch: ReviewBatch,
    live: string | undefined,
  ): Promise<ReviewBatch> {
    if (
      reviewBatchFinished(batch.phase) ||
      live === batch.id ||
      Date.now() - Date.parse(batch.startedAt) < STARTING_MS
    )
      return batch;
    // It may have finished after its record was read; its last report came before its workflow ended.
    const latest =
      (await reviewBatches(vault.records, repo.orgId, repo.repoId).read(batch.id)) ?? batch;
    return reviewBatchFinished(latest.phase) ? latest : { ...latest, phase: "failed" };
  }
  return {
    /**
     * Freezes the scope into the starter's records and starts the batch. Undefined when the
     * repository's batch is still running.
     */
    async start(
      owner: Member & { repoId: number },
      scope: DatasetScope,
      starter: { githubId: number; login: string },
    ): Promise<{ id: string } | undefined> {
      const key: DatasetKey = { ...owner, id: randomUUID() };
      const records = datasetJob(vault, key);
      const batches = reviewBatches(vault.records, key.orgId, key.repoId);
      await records.create({
        scope,
        userGithubId: starter.githubId,
        expires: Date.now() + DATASET_TTL_MS,
      });
      await batches.create({
        id: key.id,
        startedAt: new Date().toISOString(),
        startedBy: starter.login,
        limit: scope.limit,
        phase: "queued",
        fixes: 0,
        read: 0,
        skipped: [],
        originals: [],
      });
      try {
        await client.workflow.start(selfBenchReviewBatchWorkflow, {
          workflowId: reviewBatchWorkflowId(owner.orgId, owner.repoId),
          memo: { batch: key.id },
          taskQueue,
          args: [key],
          workflowExecutionTimeout: "2 days",
        });
        return { id: key.id };
      } catch (error) {
        if (error instanceof WorkflowExecutionAlreadyStartedError) {
          await Promise.all([records.destroy(), batches.destroy(key.id)]);
          return undefined;
        }
        throw error;
      }
    },

    /** Every batch the repository has had, newest first. */
    async list(repo: Repo): Promise<ReviewBatch[]> {
      const batches = reviewBatches(vault.records, repo.orgId, repo.repoId);
      const ids = await reviewBatchIds(db, repo.orgId, repo.repoId);
      const found: ReviewBatch[] = [];
      for (let offset = 0; offset < ids.length; offset += 8)
        for (const batch of await Promise.all(ids.slice(offset, offset + 8).map(batches.read)))
          if (batch) found.push(batch);
      const live = found.some((batch) => !reviewBatchFinished(batch.phase))
        ? await running(repo)
        : undefined;
      const current = await Promise.all(found.map((batch) => settled(repo, batch, live)));
      return current.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    },

    async read(repo: Repo, id: string): Promise<ReviewBatch | undefined> {
      const batch = await reviewBatches(vault.records, repo.orgId, repo.repoId).read(id);
      if (!batch || reviewBatchFinished(batch.phase)) return batch;
      return settled(repo, batch, await running(repo));
    },

    /** Stops the batch if it is the one running. Tasks it already saved stay in the dataset. */
    async cancel(repo: Repo, id: string): Promise<boolean> {
      if ((await running(repo)) !== id) return false;
      await handle(repo).cancel();
      return true;
    },
  };
}
