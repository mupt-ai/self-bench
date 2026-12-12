import type { ArtifactStore } from "../artifacts/index.js";
import type { SelfBenchWorkerConfig } from "../contracts/config/index.js";
import type { Database } from "../db/client.js";
import type { Vault } from "../db/vault.js";
import type { DariLinkGrants } from "../gateway/dari-link/link.js";
import type { SandboxCallback } from "../sandbox/contracts.js";

/**
 * What a worker process opens once and hands to each side's activities: evaluation's
 * (src/evaluation/worker.ts) and generation's (src/generation/worker.ts).
 */
export interface WorkerContext {
  readonly config: SelfBenchWorkerConfig;
  readonly artifacts: ArtifactStore;
  /** Absent on a worker without Postgres, as is the vault without its key. */
  readonly db?: Database;
  readonly vault?: Vault;
  /** Dari Link connections, which generation's and evaluation's trials mint child tokens from. */
  readonly dariLink?: DariLinkGrants;
  /** The API's address as sandboxes reach it, and the secret their grants are signed with. */
  readonly sandboxApi?: SandboxCallback;
  /** Aborted when the worker starts to stop. */
  readonly stopping: AbortSignal;
}

/** One side's activities, by the queue they run on (activity-options.ts). */
export interface WorkerActivitiesByQueue {
  readonly workflows: object;
  readonly harbor: object;
}
