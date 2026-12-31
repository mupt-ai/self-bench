import type { Client } from "@temporalio/client";
import { reviewRunClient } from "../../code-review/run/client.js";
import type { Database } from "../../db/client.js";
import { createReviewRunJobs } from "../../db/review-run-jobs.js";
import type { Vault } from "../../db/vault.js";
import type { SandboxCallback } from "../../sandbox/contracts.js";
import { reviewBatchClient } from "./client.js";

/** The review generation clients the API hands to its pull request routes. */
export function reviewClients(
  db: Database,
  client: Client,
  taskQueue: string,
  vault: Vault | undefined,
  callback: Partial<SandboxCallback> | undefined,
) {
  const reviewRunArchive = createReviewRunJobs(db);
  return {
    reviewRunArchive,
    ...(vault && { reviewBatches: reviewBatchClient(db, client, taskQueue, vault) }),
    ...(vault &&
      callback?.url &&
      callback.secret && { reviewRuns: reviewRunClient(client, taskQueue, reviewRunArchive) }),
  };
}
