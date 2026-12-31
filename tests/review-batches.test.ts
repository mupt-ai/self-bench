import { expect, setSystemTime, test } from "bun:test";
import {
  type Client,
  WorkflowExecutionAlreadyStartedError,
  WorkflowNotFoundError,
} from "@temporalio/client";
import { createVault } from "../src/db/vault.js";
import { reviewBatches } from "../src/generation/review/batches.js";
import { reviewBatchClient } from "../src/generation/review/client.js";
import { evaluationEnv, evaluationServer } from "./support/evaluation-fixture.js";
import { scope } from "./support/review-fixture.js";

test("a repository keeps every batch, runs one at a time, and reads a lost one as failed", async () => {
  const site = await evaluationServer(undefined, {}, evaluationEnv);
  const vault = createVault(site.db, evaluationEnv.SELFBENCH_EVAL_CREDENTIAL_KEY);
  let workflow: { batch: string; running: boolean } | undefined;
  const client = {
    workflow: {
      async start(_: unknown, options: { workflowId: string; memo: { batch: string } }) {
        if (workflow?.running)
          throw new WorkflowExecutionAlreadyStartedError("running", options.workflowId, "batch");
        workflow = { batch: options.memo.batch, running: true };
      },
      getHandle: (id: string) => ({
        async describe() {
          if (!workflow) throw new WorkflowNotFoundError("none", id, undefined);
          return {
            status: { name: workflow.running ? "RUNNING" : "CANCELLED" },
            memo: { batch: workflow.batch },
          };
        },
        async cancel() {
          if (workflow) workflow.running = false;
        },
      }),
    },
  } as unknown as Client;
  try {
    const batches = reviewBatchClient(site.db, client, "queue", vault);
    const repo = { orgId: site.repo.orgId, repoId: site.repo.id };
    const owner = { ...repo, userId: site.user.id };
    const starter = { githubId: site.user.githubId, login: "ada" };
    const first = await batches.start(owner, scope, starter);
    if (!first) throw new Error("The first batch should start");
    expect(await batches.start(owner, scope, starter)).toBeUndefined();
    // The workspace's record names no model, credential or spending limit.
    expect(await batches.list(repo)).toEqual([
      {
        id: first.id,
        startedAt: expect.any(String),
        startedBy: "ada",
        limit: scope.limit,
        phase: "queued",
        fixes: 0,
        read: 0,
        skipped: [],
        originals: [],
      },
    ]);
    const progress = {
      phase: "verification" as const,
      fixes: 3,
      read: 3,
      skipped: [{ pull: 31, reason: "Does not correct a bug" }],
      originals: [{ pull: 7, status: "task" as const, caseId: "c".repeat(64) }],
    };
    await reviewBatches(vault.records, repo.orgId, repo.repoId).report(first.id, progress);
    expect(await batches.read(repo, first.id)).toMatchObject({ ...progress, startedBy: "ada" });
    expect(await batches.read({ ...repo, repoId: repo.repoId + 1 }, first.id)).toBeUndefined();

    expect(await batches.cancel(repo, crypto.randomUUID())).toBe(false);
    expect(await batches.cancel(repo, first.id)).toBe(true);
    expect(await batches.cancel(repo, first.id)).toBe(false);
    // Its workflow ended without a last report: once it cannot still be starting, it has failed.
    expect((await batches.read(repo, first.id))?.phase).toBe("verification");
    setSystemTime(Date.now() + 61_000);
    expect(await batches.read(repo, first.id)).toMatchObject({ ...progress, phase: "failed" });

    const second = await batches.start(owner, scope, starter);
    if (!second) throw new Error("A batch should start once the first has ended");
    expect((await batches.list(repo)).map((batch) => [batch.id, batch.phase])).toEqual([
      [second.id, "queued"],
      [first.id, "failed"],
    ]);
  } finally {
    setSystemTime();
    await site.close();
  }
}, 15000);
