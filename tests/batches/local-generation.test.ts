import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout } from "node:timers/promises";
import { asyncLocalStorage, type Context } from "@temporalio/activity";
import { and, eq } from "drizzle-orm";
import { loadWorkerConfig } from "../../src/contracts/config/index.js";
import { localAttemptSchema } from "../../src/contracts/local-generation.js";
import { createBatchStore } from "../../src/db/batches.js";
import { orgMembers } from "../../src/db/schema.js";
import { createActivities } from "../../src/generation/pipeline/activities.js";
import { fixture, ROOT } from "../support/batch-fixture.js";
import { greenOutcome } from "../support/workflow-fixture.js";

const settings = {
  authorModel: "fable",
  verifierModel: "fable",
  reasoning: "high",
  sandbox: "docker",
  modelAccess: "local",
};
const submit = (
  f: Awaited<ReturnType<typeof fixture>>,
  extras: object = {},
  generation = settings,
) =>
  f.request(ROOT, {
    method: "POST",
    body: JSON.stringify({
      candidateCounts: { easy: 1, medium: 0, hard: 0 },
      generation,
      ...extras,
    }),
  });

function useDocker() {
  const before = process.env.SELFBENCH_ALLOW_DOCKER_SANDBOX;
  process.env.SELFBENCH_ALLOW_DOCKER_SANDBOX = "true";
  return () => {
    if (before === undefined) delete process.env.SELFBENCH_ALLOW_DOCKER_SANDBOX;
    else process.env.SELFBENCH_ALLOW_DOCKER_SANDBOX = before;
  };
}

test("local attempts are bound to the batch owner, workspace, API key and one live lease", async () => {
  const restore = useDocker();
  try {
    let time = Date.now();
    const f = await fixture({ local: true, now: () => new Date(time) });
    expect((await submit(f, { unit: "feature" })).status).toBe(400);
    expect((await submit(f, {}, { ...settings, authorModel: "gpt-6.3-astra" })).status).toBe(400);
    const cancelled = await (await submit(f)).json();
    await createBatchStore(f.db).cancel(cancelled.runId);
    expect(
      await f.local.active({
        runId: cancelled.runId,
        owner: f.user.id,
        orgId: f.tenant.id,
        repoId: f.repo.id,
      }),
    ).toBe(false);
    const started = await submit(f);
    expect(started.status).toBe(202);
    const { runId } = await started.json();
    const path = `${ROOT}/${runId}`;
    const scope = { runId, orgId: f.tenant.id, repoId: f.repo.id, owner: f.user.id };
    const job = {
      id: randomUUID(),
      stage: "discovery",
      model: "fable",
      schema: {},
      prompt: "Synthetic PR metadata",
    } as const;
    await f.local.enqueue(scope, job);
    const makeKey = (userId: number, subscriptions = true) =>
      f.keys.create(userId, { name: "fixture", scope: "write", subscriptions });
    const key = await makeKey(f.user.id);
    const second = await makeKey(f.user.id);
    const other = await makeKey(f.other.id);
    const ordinary = await makeKey(f.user.id, false);
    const auth = (secret: string) => ({ authorization: `Bearer ${secret}` });
    const poll = (secret: string) => f.request(`${path}/local`, { headers: auth(secret) });
    expect((await poll(other.secret)).status).toBe(404);
    expect((await poll(ordinary.secret)).status).toBe(404);
    expect((await poll("test-session")).status).toBe(404);
    expect((await poll(key.secret)).status).toBe(200);
    expect(
      (await f.request(`${path}/cancel`, { method: "POST", headers: auth("other-session") }))
        .status,
    ).toBe(403);
    const lease = randomUUID();
    const act = (action: string, secret = key.secret, result?: object, id = job.id) =>
      f.request(`${path}/local`, {
        method: "POST",
        headers: auth(secret),
        body: JSON.stringify({ id, lease, action, result }),
      });
    // Approve just before the waiting deadline; the live execution gets its own budget.
    for (let i = 0; i < 45; i++) {
      await f.local.outcome(scope, job.id);
      time += 19_900;
    }
    expect((await act("claim")).status).toBe(200);
    time += 10_000;
    expect(await f.local.outcome(scope, job.id)).toEqual({ kind: "waiting" });
    expect((await act("heartbeat")).status).toBe(200);
    expect((await act("claim")).status).toBe(409);
    expect((await act("heartbeat", second.secret)).status).toBe(409);
    expect((await act("complete", key.secret, { token: "not-a-result" })).status).toBe(409);
    time += 20_001;
    expect(await f.local.outcome(scope, job.id)).toEqual({ kind: "offline" });
    expect((await act("complete", key.secret, { pullRequests: [7] })).status).toBe(409);
    const retry = { ...job, id: randomUUID() };
    await f.local.enqueue(scope, retry);
    expect((await act("complete", key.secret, { pullRequests: [7] }, retry.id)).status).toBe(409);
    expect((await act("claim", key.secret, undefined, retry.id)).status).toBe(200);
    expect((await act("upload", key.secret, undefined, retry.id)).status).toBe(200);
    expect((await act("heartbeat", key.secret, undefined, retry.id)).status).toBe(200);
    time += 25_000;
    expect(await f.local.outcome(scope, retry.id)).toEqual({ kind: "waiting" });
    expect((await act("heartbeat", key.secret, undefined, retry.id)).status).toBe(200);
    await f.keys.revoke(f.user.id, key.key.id);
    expect(await f.local.outcome(scope, retry.id)).toEqual({ kind: "revoked" });
    await f.db
      .delete(orgMembers)
      .where(and(eq(orgMembers.orgId, f.tenant.id), eq(orgMembers.userId, f.user.id)));
    await f.db.insert(orgMembers).values({ orgId: f.tenant.id, userId: f.user.id, role: "member" });
    expect((await poll(second.secret)).status).toBe(404);
    expect(await f.local.outcome(scope, retry.id)).toEqual({ kind: "revoked" });
    expect((await f.request(`${path}/cancel`, { method: "POST" })).status).toBe(202);
  } finally {
    restore();
  }
});

const syntheticPatch =
  "diff --git a/example b/example\n--- a/example\n+++ b/example\n@@ -1 +1 @@\n-before\n+after\n";
const output = {
  "instruction.md": "Describe a synthetic behavior.",
  Dockerfile: "FROM debian:bookworm\nADD repo.tar.gz /app/\n",
  "smoke.sh": "#!/bin/sh\nexit 0\n",
  "run-tests.sh": "#!/bin/sh\nexit 0\n",
  "test.patch": syntheticPatch.replaceAll("example", "test.txt"),
  "gold.patch": syntheticPatch,
  "services.sh": "",
};

test("worker uses only approved local results for discovery, authoring and review", async () => {
  const restore = useDocker();
  const previous = process.env.GITHUB_API_URL;
  const sha = "a".repeat(40);
  const server = createServer((req, res) => {
    if (req.url?.includes("/compare/")) {
      res.end(syntheticPatch);
      return;
    }
    const response = req.url?.endsWith("/pulls/7")
      ? {
          merged: true,
          merge_commit_sha: sha,
          additions: 22,
          changed_files: 1,
          title: "Synthetic behavior",
          html_url: "https://github.com/owner/repo/pull/7",
        }
      : { parents: [{ sha: "b".repeat(40) }] };
    res.setHeader("content-type", "application/json").end(JSON.stringify(response));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture address missing");
    process.env.GITHUB_API_URL = `http://127.0.0.1:${address.port}`;
    const f = await fixture({ local: true });
    expect((await submit(f)).status).toBe(202);
    const run = f.started[0];
    if (!run || !f.vault) throw new Error("Expected a configured local run");
    expect(run.generation?.routes).toBeUndefined();
    expect(JSON.stringify(run)).not.toContain("secret-token");
    const key = await f.keys.create(f.user.id, {
      name: "test runner",
      scope: "write",
      subscriptions: true,
    });
    const path = `${ROOT}/${run.runId}/local`;
    const headers = { authorization: `Bearer ${key.secret}` };
    const worker = createActivities(
      loadWorkerConfig({
        SELFBENCH_ARTIFACT_DIR: f.directory,
        SELFBENCH_SANDBOX_SECRET: "x".repeat(32),
        SELFBENCH_SANDBOX_CALLBACK_URL: "https://sandbox.invalid",
      }),
      f.vault,
      undefined,
      undefined,
      f.local,
    );
    const context = {
      info: { attempt: 1 },
      heartbeat() {},
      cancellationSignal: new AbortController().signal,
    } as unknown as Context;
    const processAttempt = async <T>(
      action: () => Promise<T>,
      phase: "discovery" | "authoring" | "review",
      result: object,
    ) => {
      const work = asyncLocalStorage.run(context, action);
      void work.catch(() => undefined);
      let job: unknown;
      for (let check = 0; !job && check < 80; check++) {
        const next = await f.request(path, { headers });
        expect(next.status).toBe(200);
        job = (await next.json()).job;
        if (!job) await setTimeout(25);
      }
      const attempt = localAttemptSchema.parse(job);
      expect(attempt.stage).toBe(phase);
      expect(attempt.prompt).not.toContain("secret-token");
      const lease = randomUUID();
      for (const mutation of [{ action: "claim" }, { action: "complete", result }]) {
        expect(
          (
            await f.request(path, {
              method: "POST",
              headers,
              body: JSON.stringify({ id: attempt.id, lease, ...mutation }),
            })
          ).status,
        ).toBe(200);
      }
      return await work;
    };
    run.provenance = await f.artifacts.put(
      `runs/${run.runId}/synthetic.jsonl`,
      Buffer.from(
        JSON.stringify({
          sourceType: "github-pull-request",
          sourceUrl: "https://github.com/owner/repo/pull/7",
          sourcePr: 7,
          messageIndex: 0,
          sessionId: "fake",
          content: "Synthetic behavior",
        }),
      ),
      "application/x-ndjson",
    );
    const discovery = {
      run,
      wave: 0,
      shardIndex: 0,
      shardCount: 1,
      targetCounts: run.candidateCounts,
      excludedSourcePrs: [],
    };
    const found = await processAttempt(() => worker.startDiscoveryShard(discovery), "discovery", {
      pullRequests: [7, 9999],
    });
    const { candidates } = await worker.finishDiscoveryShard({ ...discovery, outcome: found });
    expect(candidates).toHaveLength(1);
    const candidate = candidates[0];
    if (!candidate) throw new Error("synthetic candidate missing");
    const author = { run, candidate, round: 1, turn: 1, verifiesLeft: 0 };
    const authored = await processAttempt(
      () => worker.startAuthoringTurn(author),
      "authoring",
      output,
    );
    const finished = await worker.finishAuthoringTurn({ ...author, outcome: authored });
    if (finished.kind !== "submitted") throw new Error("No draft submitted");
    const checked = greenOutcome(finished.task, "authoring", 1);
    const report = await f.artifacts.put(
      `runs/${run.runId}/synthetic-green.json`,
      Buffer.from(JSON.stringify(checked.report)),
      "application/json",
    );
    if (!checked.task) throw new Error("missing check fixture");
    const review = { run, candidate, round: 1, task: checked.task, report };
    const reviewed = await processAttempt(() => worker.startReviewRound(review), "review", {
      kind: "accepted",
      reason: "Synthetic accepted task.",
    });
    expect(
      await f.artifacts.stat(
        `runs/${run.runId}/review/${candidate.candidateId}/round-1/result.json`,
      ),
    ).toBeDefined();
    expect(await worker.startReviewRound(review)).toEqual(reviewed);
    expect((await worker.finishReviewRound({ ...review, outcome: reviewed })).kind).toBe(
      "accepted",
    );
  } finally {
    if (previous === undefined) delete process.env.GITHUB_API_URL;
    else process.env.GITHUB_API_URL = previous;
    restore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 15_000);
