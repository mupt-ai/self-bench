import { randomUUID } from "node:crypto";
import {
  type Client,
  WorkflowExecutionAlreadyStartedError,
  WorkflowNotFoundError,
} from "@temporalio/client";
import type { ReviewCase } from "../../code-review/history/index.js";
import type { Member } from "../../db/member-records.js";
import type { Vault } from "../../db/vault.js";
import {
  cancelDataset,
  type DatasetPhase,
  type DatasetResult,
  datasetPhase,
  decideDataset,
  selfBenchValidationBenchDatasetWorkflow,
} from "../../workflows/code-review/generate-dataset.js";
import { versionedCases } from "./cases.js";
import { checkDecision } from "./decision.js";
import { DATASET_TTL_MS, datasetJob } from "./job.js";
import type { DatasetDecision, DatasetKey, DatasetScope } from "./types.js";

/** One dataset run per repository at a time, so the workflow ID names the repository only. */
const datasetWorkflowId = (orgId: number, repoId: number) =>
  `review-dataset-vb1-${orgId}-${repoId}`;

/** What a person sees of the repository's dataset run. */
export type DatasetStatus =
  | { status: "IDLE" }
  | {
      status: "RUNNING";
      id: string;
      phase: "discovery" | "mining" | "verification";
      total: number;
      completed: number;
    }
  | { status: "AWAITING_APPROVAL"; id: string; cases: ReviewCase[] }
  | {
      status: "COMPLETED";
      id: string;
      outcome: DatasetResult["status"];
      summary: Omit<DatasetResult, "run" | "status">;
    }
  | { status: "FAILED" };

/** Why a decision or cancellation was not accepted. Maps to an HTTP status in the route. */
export type DatasetAction =
  | { ok: true; id: string }
  | { ok: false; code: 404 | 409 | 400; error: string };

type Owner = Member & { repoId: number };

/**
 * The API's side of dataset runs: starts and watches the repository's run, and forwards a person's
 * decision or cancellation to it. The owner's private records are read with the owner's key, so
 * only the owner can see candidates or decide on them.
 */
export function datasetClient(client: Client, taskQueue: string, vault: Vault) {
  const handle = (orgId: number, repoId: number) =>
    client.workflow.getHandle(datasetWorkflowId(orgId, repoId));
  /** The V1 workflow ID is separate so retired jobs cannot block the new protocol. */
  async function livePhase(orgId: number, repoId: number): Promise<DatasetPhase | undefined> {
    try {
      const { status } = await handle(orgId, repoId).describe();
      if (status.name !== "RUNNING") return undefined;
      return await handle(orgId, repoId).query(datasetPhase);
    } catch (error) {
      if (error instanceof WorkflowNotFoundError) return undefined;
      throw error;
    }
  }
  /** Answers why `id` cannot be acted on, or undefined when it names the awaiting run. */
  async function awaiting(owner: Owner, id: string): Promise<DatasetPhase | DatasetAction> {
    const record = await datasetJob(vault, { ...owner, id } as DatasetKey)
      .read()
      .catch(() => undefined);
    if (record?.value.scope.protocol !== "validationbench-v1")
      return { ok: false, code: 404, error: "Dataset run not found." };
    const live = await livePhase(owner.orgId, owner.repoId);
    if (!live || live.run !== id || live.phase !== "awaiting")
      return { ok: false, code: 409, error: "This dataset run is not awaiting a decision." };
    return live;
  }
  /** The awaiting run's cases from the owner's records; none when the caller is not the owner. */
  async function ownerCases(owner: Owner, live: DatasetPhase): Promise<ReviewCase[]> {
    const ownerKey: DatasetKey = { ...owner, id: live.run };
    const job = datasetJob(vault, ownerKey);
    const record = await job.read().catch(() => undefined);
    if (!record) return [];
    const rows = await job.readPulls(live.kept);
    return versionedCases(rows);
  }
  return {
    /**
     * Freezes the scope into the owner's records and starts the run. Undefined when a run for the
     * repository is still alive.
     */
    async start(
      owner: Owner,
      scope: DatasetScope,
      userGithubId: number,
    ): Promise<{ id: string } | undefined> {
      const key: DatasetKey = { ...owner, id: randomUUID() };
      const records = datasetJob(vault, key);
      await records.create({
        scope,
        userGithubId,
        expires: Date.now() + DATASET_TTL_MS,
      });
      try {
        await client.workflow.start(selfBenchValidationBenchDatasetWorkflow, {
          workflowId: datasetWorkflowId(owner.orgId, owner.repoId),
          taskQueue,
          args: [key],
          workflowExecutionTimeout: "14 days",
        });
        return { id: key.id };
      } catch (error) {
        if (error instanceof WorkflowExecutionAlreadyStartedError) {
          await records.destroy([]);
          return undefined;
        }
        throw error;
      }
    },

    /** The repository's current run: scanning, awaiting a decision, or its finished outcome. */
    async status(owner: Owner): Promise<DatasetStatus> {
      const { orgId, repoId } = owner;
      try {
        const live = await livePhase(orgId, repoId);
        if (live?.phase === "awaiting") {
          // Only the owner's records hold the candidates; anyone else sees that a decision is due.
          const cases = await ownerCases(owner, live);
          return { status: "AWAITING_APPROVAL", id: live.run, cases };
        }
        if (live && live.phase !== "closed")
          return {
            status: "RUNNING",
            id: live.run,
            phase: live.phase,
            total: live.total,
            completed: live.completed,
          };
        if (live)
          return {
            status: "RUNNING",
            id: live.run,
            phase: "verification",
            total: live.total,
            completed: live.completed,
          };
        const { status, runId } = await handle(orgId, repoId).describe();
        if (status.name !== "COMPLETED")
          return { status: status.name === "FAILED" ? "FAILED" : "IDLE" };
        const result = await client.workflow
          .getHandle<typeof selfBenchValidationBenchDatasetWorkflow>(
            datasetWorkflowId(orgId, repoId),
            runId,
          )
          .result();
        const { run, status: outcome, ...summary } = result;
        return { status: "COMPLETED", id: run, outcome, summary };
      } catch (error) {
        if (error instanceof WorkflowNotFoundError) return { status: "IDLE" };
        throw error;
      }
    },

    /** Records a person's decision, after checking it names this run's awaiting cases. */
    async decide(owner: Owner, id: string, decision: DatasetDecision): Promise<DatasetAction> {
      const phase = await awaiting(owner, id);
      if (!("phase" in phase)) return phase;
      const problem = checkDecision(phase.cases, decision);
      if (problem) return { ok: false, code: 400, error: problem };
      await handle(owner.orgId, owner.repoId).signal(decideDataset, { run: id, decision });
      return { ok: true, id };
    },

    /** Ends the awaiting run without publishing. */
    async cancel(owner: Owner, id: string): Promise<DatasetAction> {
      const phase = await awaiting(owner, id);
      if (!("phase" in phase)) return phase;
      await handle(owner.orgId, owner.repoId).signal(cancelDataset, { run: id });
      return { ok: true, id };
    },
  };
}
