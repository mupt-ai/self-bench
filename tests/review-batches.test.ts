import { expect, setSystemTime, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import {
  type Client,
  WorkflowExecutionAlreadyStartedError,
  WorkflowNotFoundError,
} from "@temporalio/client";
import type { PullRequestRoutesOptions } from "../src/api/routes/pull-requests.js";
import { reviewBatchRoute } from "../src/api/routes/review-datasets.js";
import type { User } from "../src/db/users.js";
import { createVault } from "../src/db/vault.js";
import { reviewBatches } from "../src/generation/review/batches.js";
import { reviewBatchClient } from "../src/generation/review/client.js";
import { evaluationEnv, evaluationServer } from "./support/evaluation-fixture.js";
import { scope } from "./support/review-fixture.js";

test("a repository keeps every batch, runs one at a time, and reads a lost one as failed", async () => {
  const site = await evaluationServer(undefined, {}, evaluationEnv);
  const vault = createVault(site.db, evaluationEnv.SELFBENCH_EVAL_CREDENTIAL_KEY);
  let workflow: { batch: string; running: boolean } | undefined;
  /** Runs between a read of the record and the answer about its workflow. */
  let beforeDescribe = async () => {};
  const client = {
    workflow: {
      async start(_: unknown, options: { workflowId: string; memo: { batch: string } }) {
        if (workflow?.running)
          throw new WorkflowExecutionAlreadyStartedError("running", options.workflowId, "batch");
        workflow = { batch: options.memo.batch, running: true };
      },
      getHandle: (id: string) => ({
        async describe() {
          await beforeDescribe();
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

    // A batch that finishes while it is being read shows how it finished, not a failure.
    setSystemTime(Date.now() + 61_000);
    beforeDescribe = async () => {
      if (!workflow?.running) return;
      workflow.running = false;
      await reviewBatches(vault.records, repo.orgId, repo.repoId).report(second.id, {
        ...progress,
        phase: "complete",
      });
    };
    expect(await batches.read(repo, second.id)).toMatchObject({ ...progress, phase: "complete" });
  } finally {
    setSystemTime();
    await site.close();
  }
}, 15000);

test("batch routes list, read and cancel for any member, and keep the address installed CLIs use", async () => {
  const id = "0f6a3c1e-2b4d-4e5f-8a9b-1c2d3e4f5a6b";
  const batch = { id, phase: "verification" };
  let stored = [batch];
  const cancelled: string[] = [];
  const options = {
    publicUrl: "https://app.test",
    auth: { githubApiUrl: "https://api.github.com" },
    users: {
      gitHubToken: async () => "mock",
      orgsFor: async () => [{ id: 7, login: "org", kind: "org", github: [{ login: "org" }] }],
    },
    repos: {
      find: async () => ({
        id: 8,
        kind: "github",
        codeReview: true,
        githubId: 11,
        fullName: "org/repo",
      }),
    },
    fetchImpl: async () => Response.json({ full_name: "org/repo", name: "repo", id: 11 }),
    reviewBatches: {
      list: async () => stored,
      read: async (_: unknown, wanted: string) => stored.find((item) => item.id === wanted),
      async cancel(_: unknown, wanted: string) {
        if (wanted !== id) return false;
        cancelled.push(wanted);
        return true;
      },
    },
  } as unknown as PullRequestRoutesOptions;
  async function call(suffix: string, body?: unknown) {
    let status = 0;
    let result = "";
    const response = {
      setHeader() {},
      writeHead(code: number) {
        status = code;
      },
      end(text: string) {
        result = text;
      },
    } as unknown as ServerResponse;
    const request = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {
      method: body ? "POST" : "GET",
      headers: { origin: "https://app.test", "content-type": "application/json" },
    }) as IncomingMessage;
    const url = new URL(`/api/orgs/org/repos/org/repo/code-review/${suffix}`, "https://app.test");
    const handled = await reviewBatchRoute(options, request, url, response, {
      id: 1,
      githubId: 2,
    } as User);
    return handled ? { status, data: JSON.parse(result) } : undefined;
  }
  expect((await call("batches"))?.data).toEqual({ batches: [batch] });
  expect((await call(`batches/${id}`))?.data).toEqual(batch);
  expect((await call(`batches/${crypto.randomUUID()}`))?.status).toBe(404);
  expect((await call(`batches/${id}/cancel`, {}))?.status).toBe(202);
  expect((await call(`batches/${crypto.randomUUID()}/cancel`, {}))?.status).toBe(409);
  // An installed CLI reads the latest batch, cancels by ID, and is told deciding is gone.
  expect((await call("dataset"))?.data).toEqual(batch);
  expect((await call("dataset/cancel", { id }))?.status).toBe(202);
  expect(cancelled).toEqual([id, id]);
  const decided = await call("dataset/decide", { id, accept: [], reject: [] });
  expect(decided?.status).toBe(410);
  expect(decided?.data.error).toContain("no longer wait");
  stored = [];
  expect((await call("dataset"))?.data).toEqual({ phase: "idle" });
  // The task routes beside these are not this route's to answer.
  expect(await call(`${"a".repeat(64)}/files`)).toBeUndefined();
});
