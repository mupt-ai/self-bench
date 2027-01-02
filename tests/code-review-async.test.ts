import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeReviewJobsRoute } from "../src/api/routes/code-review-jobs.js";
import { LocalArtifactStore } from "../src/artifacts/local.js";
import { reviewAttempt } from "../src/code-review/attempt.js";
import { reviewRunActivities } from "../src/code-review/run/activities.js";
import { REVIEW_RUN_QUEUE_MS } from "../src/code-review/run/contracts.js";
import { reviewStore } from "../src/code-review/store.js";
import { createRepoStore } from "../src/db/repos.js";
import { createReviewRunJobs } from "../src/db/review-run-jobs.js";
import { createUserStore } from "../src/db/users.js";
import type { SelfBenchGatewayDeps } from "../src/gateway/platform.js";
import { canonicalJson, sha256 } from "../src/lib/hash.js";
import { seed, snapshot, unexpected } from "./code-review-scoring-fixture.js";
import { testDatabase } from "./support/test-database.js";

async function fixture() {
  const { db, close } = await testDatabase();
  const users = createUserStore(db, { secret: "synthetic" });
  const createUser = (githubId: number, login: string) =>
    users.upsert({ githubId, login, token: "synthetic", scopes: "repo", orgs: [] });
  const user = await createUser(701, "test");
  const other = await createUser(702, "other");
  const [tenant] = await users.orgsFor(user.id);
  const [otherTenant] = await users.orgsFor(other.id);
  if (!tenant || !otherTenant) throw new Error("No synthetic workspace");
  const repos = createRepoStore(db);
  const repo = await repos.connect({
    orgId: tenant.id,
    githubId: 7,
    fullName: seed.repository,
    defaultBranch: "main",
    private: true,
    connectedBy: user.id,
    list: "code-review",
  });
  const otherRepo = await repos.connect({
    orgId: otherTenant.id,
    githubId: 7,
    fullName: seed.repository,
    defaultBranch: "main",
    private: true,
    connectedBy: other.id,
    list: "code-review",
  });
  if (repo.githubId === null) throw new Error("No synthetic GitHub identity");
  const root = await mkdtemp(join(tmpdir(), "review-async-"));
  const artifacts = new LocalArtifactStore(root);
  const store = reviewStore(artifacts, tenant.id, repo.id);
  const approved = await store.saveCase(seed);
  await store.decide(approved.id, "approve", user.id);
  const owner = { orgId: tenant.id, repoId: repo.id, userId: user.id };
  const outside = { orgId: otherTenant.id, repoId: otherRepo.id, userId: other.id };
  const credentialId = randomUUID();
  const reviewer = { credentialId, model: "openai/gpt-6.2-sol" };
  const selection = {
    requestId: randomUUID(),
    caseId: approved.id,
    reviewer,
    novelJudges: [{ credentialId, model: "claude-sonnet-5-5" }, reviewer] as [
      typeof reviewer,
      typeof reviewer,
    ],
    maxCostUsd: 1,
    confirmSpend: true as const,
  };
  const key = { ...owner, id: selection.requestId };
  const input = {
    ...key,
    userGithubId: user.githubId,
    githubRepoId: repo.githubId,
    repository: repo.fullName,
    selection,
    revision: "initial",
    fingerprint: sha256(canonicalJson(approved)),
  };
  return {
    db,
    close: async () => {
      await close();
      await rm(root, { recursive: true, force: true });
    },
    owner,
    outside,
    other,
    artifacts,
    store,
    input,
    key,
    selection,
  };
}

test("start survives a disconnected client, rediscovery and concurrent retries cannot double book", async () => {
  const f = await fixture();
  const jobs = createReviewRunJobs(f.db);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const workflows = new Set<string>();
  let pause = true;
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const outside = url.searchParams.has("outside");
    void codeReviewJobsRoute({
      request,
      response,
      runId: url.pathname.split("/")[2],
      owner: outside ? f.outside : f.owner,
      userGithubId: f.input.userGithubId,
      githubRepoId: f.input.githubRepoId,
      repository: f.input.repository,
      store: f.store,
      client: {
        jobs,
        async dispatch(row) {
          if (row.status !== "queued") return;
          if (pause) {
            pause = false;
            started.resolve();
            await release.promise;
          }
          workflows.add(row.id);
        },
      },
    }).catch(() => response.writeHead(500).end());
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server unavailable");
    const url = `http://127.0.0.1:${address.port}/run`;
    const controller = new AbortController();
    const first = fetch(url, {
      method: "POST",
      body: JSON.stringify(f.selection),
      signal: controller.signal,
    }).catch(() => undefined);
    await started.promise;
    controller.abort();
    release.resolve();
    expect(await first).toBeUndefined();
    const recent = await fetch(url).then((r) => r.json());
    const { caseId, reviewer } = f.selection;
    expect(recent).toMatchObject({
      runs: [{ id: f.key.id, status: "queued", caseId, reviewer: reviewer.model }],
    });
    const post = (body: unknown) => fetch(url, { method: "POST", body: JSON.stringify(body) });
    const [retry, conflict] = await Promise.all([
      post(f.selection),
      post({ ...f.selection, requestId: randomUUID() }),
    ]);
    expect(retry.status).toBe(202);
    expect(conflict.status).toBe(409);
    expect(workflows.size).toBe(1);
    expect((await post({ ...f.selection, maxCostUsd: 2 })).status).toBe(409);
    const accepted = await f.store.readCase(f.selection.caseId);
    if (!accepted) throw new Error("No approved synthetic case");
    expect(await jobs.claim(f.key)).toMatchObject({ status: "running" });
    const result = await reviewAttempt(
      {
        id: f.key.id,
        reviewer: f.selection.reviewer.model,
        novelJudges: ["Anthropic", "OpenAI"],
        budgetUsd: 1,
      },
      accepted,
      snapshot,
      async () => ({ text: '{"findings":[]}', costUsd: 0 }),
      [unexpected, unexpected],
    );
    expect(result.score).not.toBeNull();
    await jobs.complete(f.key, result);
    expect(await fetch(`${url}/${f.key.id}`).then((r) => r.json())).toMatchObject({
      run: { status: "completed", result },
    });
    expect(await jobs.recentResults(f.owner)).toEqual({ runs: [result], truncated: false });
    expect(await jobs.recentResults(f.outside)).toEqual({ runs: [], truncated: false });
    expect((await fetch(`${url}/${f.key.id}?outside`)).status).toBe(404);
    expect(await fetch(`${url}?outside`).then((r) => r.json())).toEqual({ runs: [] });
    expect(await jobs.read({ ...f.key, userId: f.other.id })).toBeUndefined();

    // All approvals must hold before any paid work starts. A completed task hands its slot
    // to the next one without another submission, even if the original client retries.
    const second = await f.store.saveCase({ ...seed, pullNumber: seed.pullNumber + 1 });
    const batch = {
      ...f.selection,
      requestId: randomUUID(),
      maxCostUsd: undefined,
      additionalCaseIds: [second.id],
    };
    expect((await post(batch)).status).toBe(409);
    await f.store.decide(second.id, "approve", f.owner.userId);
    expect((await post(batch)).status).toBe(202);
    const root = { ...f.owner, id: batch.requestId };
    await jobs.claim(root);
    await jobs.complete(root, { ...result, id: root.id });
    const activities = reviewRunActivities({
      jobs,
      artifacts: f.artifacts,
      gateway: {} as SelfBenchGatewayDeps,
      access: unexpected,
      stopping: new AbortController().signal,
    });
    const next = await activities.settleValidationBenchReview(root);
    if (!next) throw new Error("Missing second review");
    expect((await post(batch)).status).toBe(202);
    expect(await activities.settleValidationBenchReview(root)).toEqual(next);
    expect(
      await fetch(url)
        .then((r) => r.json())
        .then((body) => body.runs[0]),
    ).toMatchObject({
      id: next.id,
      status: "queued",
      caseId: second.id,
      progress: { index: 2, total: 2 },
    });
    expect(await jobs.claim(next)).toMatchObject({ status: "running" });
    await jobs.complete(next, { ...result, id: next.id, caseId: second.id });
    expect(await activities.settleValidationBenchReview(next)).toBeUndefined();
  } finally {
    release.resolve();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await f.close();
  }
});

test("separate worker instances cannot replay a paid claim; settled failure keeps spend and unknown in-flight cost", async () => {
  const f = await fixture();
  try {
    const gateway = {} as SelfBenchGatewayDeps;
    const jobs = createReviewRunJobs(f.db);
    const restarted = createReviewRunJobs(f.db);
    await jobs.reserve(f.input);
    const claims = await Promise.all([jobs.claim(f.key), restarted.claim(f.key)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await jobs.beginCall(f.key)).toBe(true);
    expect(await jobs.meterCall(f.key, 0.125)).toBe(true);
    expect(await jobs.beginCall(f.key)).toBe(true); // Worker disappears during the next call.
    expect(await restarted.claim(f.key)).toBeUndefined();
    expect(await restarted.beginCall(f.key)).toBe(false);
    const activities = reviewRunActivities({
      jobs: restarted,
      artifacts: f.artifacts,
      gateway,
      access: async () => {
        throw new Error("No network");
      },
      stopping: new AbortController().signal,
    });
    await activities.settleValidationBenchReview(f.key); // Temporal runs this after the paid heartbeat times out.
    expect(await restarted.read(f.key)).toMatchObject({
      status: "failed",
      knownCostUsd: 0.125,
      costUnknown: true,
      result: null,
    });
    expect(await restarted.beginCall(f.key)).toBe(false);
    // A timed-out worker may still receive a provider receipt. Account for it exactly once;
    // the terminal state and fence still prohibit a retry or a new call for this job.
    expect(await jobs.meterCall(f.key, 0.5)).toBe(true);
    expect(await jobs.meterCall(f.key, 0.5)).toBe(false);
    expect(await restarted.read(f.key)).toMatchObject({
      status: "failed",
      knownCostUsd: 0.625,
      costUnknown: false,
    });
    expect(await restarted.beginCall(f.key)).toBe(false);
    expect(await jobs.recentResults(f.outside)).toEqual({ runs: [], truncated: false });
    expect(await jobs.reserve(f.input)).toMatchObject({ status: "failed" });
  } finally {
    await f.close();
  }
});

test("an abandoned queued job cannot claim inference after its start window", async () => {
  const f = await fixture();
  try {
    let clock = Date.now();
    const jobs = createReviewRunJobs(f.db, () => new Date(clock));
    await jobs.reserve(f.input);
    clock += REVIEW_RUN_QUEUE_MS + 1;
    expect(await jobs.claim(f.key)).toBeUndefined();
    await jobs.expire(f.owner);
    expect(await jobs.read(f.key)).toMatchObject({
      status: "failed",
      knownCostUsd: 0,
      costUnknown: false,
    });
  } finally {
    await f.close();
  }
});
