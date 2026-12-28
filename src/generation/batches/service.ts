import {
  type Client,
  WorkflowExecutionAlreadyStartedError,
  type WorkflowExecutionStatusName,
  WorkflowNotFoundError,
} from "@temporalio/client";
import { WorkflowIdReusePolicy } from "@temporalio/common";
import type { ArtifactStore } from "../../artifacts/index.js";
import {
  BATCH_LIFETIME_MS,
  BATCH_START_GRACE_MS,
} from "../../contracts/config/execution-limits.js";
import type { RunRequest } from "../../contracts/index.js";
import { createBatchStore } from "../../db/batches.js";
import type { Database } from "../../db/client.js";
import { createTaskStore } from "../../db/tasks.js";
import { createUsageStore } from "../../db/usage.js";
import { selfBenchBatchWorkflow } from "../../workflows/coding/generate-dataset.js";
import { generationCost } from "../billing/cost-status.js";
import { loadDiscoveryShards, mergeDiscoveryShards } from "../runs/discovery-shards.js";
import type { BatchStatus } from "./progress.js";
import { abandon } from "./record.js";
import { batchStatus } from "./status.js";
import { batchObserver, batchWorkflowStatus } from "./temporal.js";
import { type GenerationBatch, isFinished } from "./types.js";

export class RunNotFoundError extends Error {
  constructor(runId: string) {
    super(`run ${runId} not found`);
    this.name = "RunNotFoundError";
  }
}

/** Share activity checks across tabs. Closed IDs cannot be reused; a missing
 * workflow, however, may still be starting. Never cache a transport error. */
function batchActivity(client: Client) {
  const terminal = new Set<WorkflowExecutionStatusName>([
    "COMPLETED",
    "FAILED",
    "CANCELLED",
    "TERMINATED",
    "TIMED_OUT",
  ]);
  const checks = new Map<string, { until: number; result: Promise<boolean> }>();
  return (id: string) => {
    const cached = checks.get(id);
    if (cached && cached.until > Date.now()) return cached.result;
    checks.delete(id);
    if (checks.size >= 4096) checks.delete(checks.keys().next().value ?? "");
    const check = {
      until: Infinity,
      result: batchWorkflowStatus(client, id).then(
        (status) => {
          if (!status) {
            check.until = 0;
            return false;
          }
          check.until = Date.now() + (terminal.has(status) ? BATCH_LIFETIME_MS : 3000);
          return status === "RUNNING";
        },
        (error) => {
          if (checks.get(id) === check) checks.delete(id);
          throw error;
        },
      ),
    };
    checks.set(id, check);
    return check.result;
  };
}

/** Starts, reads and cancels batches; each batch runs as its own selfBenchBatchWorkflow. */
export function createGenerationBatches(
  db: Database,
  client: Client,
  artifacts: ArtifactStore,
  taskQueue: string,
) {
  const store = createBatchStore(db);
  const usage = createUsageStore(db);
  const observe = batchObserver(client);
  const tasks = createTaskStore(db);
  // A workflow terminated, or never started, records no outcome; a read shows its batch as
  // failed without writing anything.
  const shown = async (batch: GenerationBatch) => {
    if (isFinished(batch.phase)) return batch;
    const status = await batchWorkflowStatus(client, batch.run.runId).catch(() => "RUNNING");
    if (status === "RUNNING") return batch;
    if (!status && Date.now() - (batch.acceptedAt ?? 0) < BATCH_START_GRACE_MS) return batch;
    const abandoned = structuredClone(batch);
    abandon(abandoned, status);
    return abandoned;
  };
  return {
    async start(run: RunRequest) {
      if (await store.read(run.runId))
        throw new Error(
          "Batch ID already exists; inspect it rather than starting another execution",
        );
      await store.create({
        run,
        taskQueue,
        phase: "preparing",
        acceptedAt: Date.now(),
        shards: [],
        candidates: [],
      });
      try {
        await client.workflow.start(selfBenchBatchWorkflow, {
          workflowId: run.runId,
          taskQueue,
          args: [run.runId],
          workflowExecutionTimeout: BATCH_LIFETIME_MS,
          workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
        });
      } catch (error) {
        if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
      }
    },
    isRunning: batchActivity(client),
    list: () => store.list(),
    read: (runId: string) => store.read(runId),
    async status(runId: string): Promise<BatchStatus> {
      const stored = await store.read(runId);
      if (!stored) throw new RunNotFoundError(runId);
      const [{ batch, activity }, rows] = await Promise.all([
        shown(stored).then(observe),
        tasks.listForRun(runId),
      ]);
      let base: BatchStatus = { ...batchStatus(batch, rows), activity };
      if (batch.run.generation) {
        const { settings } = batch.run.generation;
        const orgId = batch.run.generation.orgId ?? batch.run.generation.ownerId;
        const provider = batch.run.version.executionBackend;
        const live = [...batch.shards, ...batch.candidates]
          .map((item) => (!item.result ? item.cost : undefined))
          .filter((cost) => cost !== undefined);
        const [total, ...shards] = await Promise.all([
          usage.summary(runId, orgId),
          ...batch.shards.map((shard) =>
            usage.summary(runId, orgId, {
              stage: `discover-${shard.input.wave}-${shard.input.shardIndex}`,
            }),
          ),
        ]);
        base = {
          ...base,
          cost: generationCost(total, provider, settings.authorModel, live),
          ...(base.discovery
            ? {
                discovery: {
                  ...base.discovery,
                  ...(base.discovery.shards
                    ? {
                        shards: base.discovery.shards.map((shard, index) => ({
                          ...shard,
                          cost: generationCost(
                            shards[index] ?? total,
                            provider,
                            settings.authorModel,
                            batch.shards[index]?.cost,
                          ),
                        })),
                      }
                    : {}),
                },
              }
            : {}),
        };
      }
      const listed = await loadDiscoveryShards(artifacts, runId);
      if (!listed.length && !base.discovery?.shards?.length) return base;
      return {
        ...base,
        discovery: {
          wave: base.discovery?.wave ?? 0,
          totalShards: base.discovery?.totalShards ?? listed.length,
          completedShards: base.discovery?.completedShards ?? 0,
          failedShards: base.discovery?.failedShards ?? 0,
          candidates: base.discovery?.candidates ?? base.discovered ?? 0,
          shards: mergeDiscoveryShards(base.discovery?.shards, listed),
        },
      };
    },
    /** Shows the cancel at once, then cancels the workflow, which records where it stopped. */
    async cancel(runId: string) {
      if (!(await store.cancel(runId))) return;
      try {
        await client.workflow.getHandle(runId).cancel();
      } catch (error) {
        if (!(error instanceof WorkflowNotFoundError)) throw error;
      }
    },
  };
}
