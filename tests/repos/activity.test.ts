import { expect, test } from "bun:test";
import {
  evaluations,
  generationBatches,
  orgs,
  repoRuns,
  repos,
  tasks,
  trials,
} from "../../src/db/schema.js";
import { signedIn } from "../support/sign-in.js";
import { fakeGitHub, startAuthServer, testAuthConfig } from "../support/site-fixture.js";
import { run as request } from "../support/workflow-fixture.js";

test("workspace activity shows only live runs, with progress and no secrets", async () => {
  const hub = fakeGitHub({ orgs: ["acme"], repos: [{ full_name: "acme/project" }] });
  const workflows: import("../../src/db/workflow-activity.js").LiveWorkflow[] = [];
  let incomplete = false;
  const site = await startAuthServer({
    config: testAuthConfig,
    fetchImpl: hub.fetch,
    activitySource: async () => ({ workflows, incomplete }),
  });
  try {
    const headers = await signedIn(site);
    const path = "/api/orgs/acme/activity";
    const created = await site.request("/api/orgs/acme/repos", {
      method: "POST",
      headers,
      body: JSON.stringify({ fullName: "acme/project" }),
    });
    expect(created.status).toBe(201);
    const { db } = site;
    const [repo] = await db.select().from(repos);
    if (!repo) throw new Error("Missing repository");
    const [other] = await db.insert(orgs).values({ login: "other", kind: "org" }).returning();
    if (!other) throw new Error("Missing org");
    const [foreign] = await db
      .insert(repos)
      .values({
        orgId: other.id,
        fullName: "other/private",
        githubId: 333,
        defaultBranch: "main",
        connectedBy: repo.connectedBy,
      })
      .returning();
    if (!foreign) throw new Error("Missing private repo");
    const createdAt = new Date();
    const repoId = repo.id;
    async function run(overrides: Partial<typeof evaluations.$inferInsert>, active = true) {
      const id = crypto.randomUUID();
      await db.insert(evaluations).values({
        id,
        repoId,
        createdAt,
        model: "model",
        modelLabel: "Example",
        modelName: "example",
        sandbox: "test",
        tenant: "test",
        startedBy: "user",
        status: "running",
        config: { secret: "private" },
        ...overrides,
      });
      const statuses = ["completed", "failed", "queued", active ? "running" : "queued"] as const;
      await db.insert(trials).values(
        statuses.map((status, trialIndex) => ({
          evaluationId: id,
          trialIndex,
          taskId: `task-${trialIndex}`,
          runId: "source",
          harness: "test",
          status,
        })),
      );
      return id;
    }
    const id = await run({});
    await run({ repoId: foreign.id });
    await run({ deletedAt: new Date() });
    await run({ config: { blocked: { reason: "test" } } }, false);
    await run({ status: "completed" });
    await run({ status: "queued" }, false);
    await run({}, false);
    expect((await site.request("/api/orgs/other/activity", { headers })).status).toBe(404);
    const response = await site.request(path, { headers });
    expect(await response.json()).toEqual({
      incomplete: false,
      jobs: [
        {
          kind: "evaluation",
          id,
          name: "acme/project",
          scope: "repo",
          state: "running",
          model: "Example",
          active: 1,
          done: 2,
          total: 4,
          createdAt: createdAt.toISOString(),
        },
      ],
    });
    // With no trial running, only a run whose workflow is live is listed.
    const blocked = await run({ config: { blocked: { reason: "Key rejected" } } }, false);
    const starting = crypto.randomUUID();
    await db.insert(evaluations).values({
      id: starting,
      repoId,
      createdAt,
      model: "model",
      modelLabel: "Example",
      modelName: "example",
      sandbox: "test",
      tenant: "test",
      startedBy: "user",
      status: "queued",
      config: {},
    });
    await db.insert(trials).values({
      evaluationId: starting,
      trialIndex: 0,
      taskId: "task-0",
      runId: "source",
      harness: "test",
      status: "queued",
    });
    const hidden = await run({ repoId: foreign.id }, false);
    const finished = await run({ status: "completed" }, false);
    for (const runId of [blocked, starting, hidden, finished])
      workflows.push({
        type: "selfBenchEvaluationRunWorkflow",
        id: `evaluation/${repoId}/${runId}`,
        started: createdAt,
      });
    // A run no worker has recorded yet is known only from its workflow; a deleted one stays hidden.
    const unrecorded = crypto.randomUUID();
    const deleted = await run({ deletedAt: new Date() }, false);
    for (const [owner, runId] of [
      [repoId, unrecorded],
      [repoId, deleted],
      [foreign.id, crypto.randomUUID()],
    ])
      workflows.push({
        type: "selfBenchEvaluationRunWorkflow",
        id: `evaluation/${owner}/${runId}`,
        started: createdAt,
        model: "Example",
        trials: 3,
      });
    const idle = (await (await site.request(path, { headers })).json()) as {
      jobs: { id: string; state: string; reason?: string }[];
    };
    expect(new Map(idle.jobs.map((job) => [job.id, [job.state, job.reason]]))).toEqual(
      new Map([
        [id, ["running", undefined]],
        [blocked, ["blocked", "Key rejected"]],
        [starting, ["starting", undefined]],
        [unrecorded, ["starting", undefined]],
      ]),
    );
    workflows.length = 0;
    for (const runId of ["closed", "unknown", "expired", "live"]) {
      await db.insert(repoRuns).values({ repoId, runId, attachedBy: repo.connectedBy });
      await db.insert(generationBatches).values({
        runId,
        createdAt: runId === "expired" ? new Date(0) : createdAt,
        state: {
          run: { ...request, runId },
          taskQueue: "generation",
          phase: "authoring",
          shards: [],
          candidates: [],
        },
      });
    }
    for (const id of ["live", "expired"])
      workflows.push({ type: "selfBenchBatchWorkflow", id, started: createdAt });
    incomplete = true;
    const partial = (await (await site.request(path, { headers })).json()) as {
      jobs: { id: string }[];
      incomplete: boolean;
    };
    expect(partial.incomplete).toBe(true);
    expect(partial.jobs.map((job) => job.id).sort()).toEqual([id, "live"].sort());
    incomplete = false;
    for (const [runId, owner] of [
      ["single", repoId],
      ["live", repoId],
      ["hidden", foreign.id],
      ["missing", repoId],
    ] as const) {
      const workflowId = `${runId}/candidate/a`;
      await db.insert(tasks).values({
        repoId: owner,
        runId,
        workflowId,
        taskId: "fix-index",
        candidateId: "a",
        difficulty: "medium",
        pipelineStatus: "in_progress",
        stage: "Authoring",
      });
      if (runId !== "missing")
        workflows.push({ type: "selfBenchAuthorWorkflow", id: workflowId, started: createdAt });
    }
    workflows.push(
      {
        type: "selfBenchRegradeWorkflow",
        id: `evaluation/${repoId}/${id}/regrade`,
        started: createdAt,
      },
      {
        type: "selfBenchModelSummaryWorkflow",
        id: `model-summaries/${foreign.id}`,
        started: createdAt,
      },
    );
    const mixed = (await (await site.request(path, { headers })).json()) as {
      jobs: { kind: string; runId?: string }[];
    };
    expect(mixed.jobs.map((j) => j.kind).sort()).toEqual([
      "evaluation",
      "generation",
      "regrade",
      "task",
    ]);
    expect(mixed.jobs.find((j) => j.kind === "task")?.runId).toBe("single");
  } finally {
    await site.stop();
  }
});
