import { expect, test } from "bun:test";
import { createRepoStore } from "../src/db/repos.js";
import { createTaskStore } from "../src/db/tasks.js";
import { saveEvaluation } from "../src/evaluation/store.js";
import { fixture, groupRun, groupSuite, json, request } from "./support/group-fixture.js";
import { seedTasks } from "./support/task-rows.js";

groupSuite();

/** A custom benchmark `evals/data-bugs` with two approved tasks and a run passing one. */
async function customBenchmark() {
  const repos = createRepoStore(fixture.database.db);
  const tasks = createTaskStore(fixture.database.db);
  const evalRepo = await repos.createEval({
    orgId: fixture.orgId,
    slug: "data-bugs",
    createdBy: 1,
  });
  if (!evalRepo) throw new Error("eval not created");
  await seedTasks(
    fixture.database.db,
    ["t1", "t2"].map((name) => ({
      repoId: evalRepo.id,
      runId: "gen-eval",
      candidateId: `eval-${name}`,
      taskId: name,
      pipelineStatus: "accepted" as const,
      bundleKey: `tasks/eval-${name}.tar.gz`,
    })),
  );
  for (const name of ["t1", "t2"]) {
    const task = await tasks.find(evalRepo.id, "gen-eval", name);
    if (task) await tasks.review(task.id, { decision: "approve", note: "", userId: 1 });
  }
  const run = groupRun({ repoId: evalRepo.id }, "sol", { 11: ["t1"] }, [11]);
  await saveEvaluation(fixture.artifacts, {
    ...run,
    trials: run.trials.map((trial) => ({ ...trial, runId: "gen-eval" })),
  });
}

test("a custom benchmark is released like a public one, under /evals/<workspace>/<name>", async () => {
  await customBenchmark();
  const base = "/api/orgs/acme/repos/evals/data-bugs/releases";
  const view = await json<{ preview: { fingerprint: string; settings: { key: string }[] } }>(
    `${base}/preview`,
  );
  expect(view.preview.settings).toHaveLength(1);
  const released = await request(base, {
    method: "POST",
    body: JSON.stringify({
      settings: view.preview.settings.map((setting) => setting.key),
      head: null,
      fingerprint: view.preview.fingerprint,
    }),
  });
  expect(released.status).toBe(201);

  const page = await request("/api/public/results/evals/acme/data-bugs");
  expect(page.status).toBe(200);
  expect(await page.json()).toMatchObject({
    lines: [
      {
        release: {
          repository: { fullName: "acme/data-bugs" },
          benchmark: { ref: "custom" },
          publisher: { login: "acme" },
          settings: [{ accuracy: 50, tasks: 2 }],
        },
      },
    ],
  });
  // It is not a repository's page: the same name without `evals` is nothing.
  expect((await request("/api/public/results/acme/data-bugs")).status).toBe(404);

  const [row] = (await json<{ releases: { id: string }[] }>(base)).releases;
  const withdrawn = await request(`${base}/${row?.id}/withdraw`, { method: "POST", body: "{}" });
  expect(withdrawn.status).toBe(200);
  expect((await request("/api/public/results/evals/acme/data-bugs")).status).toBe(404);
});

test("an unlisted workspace may not release a custom benchmark", async () => {
  const configured = process.env.SELFBENCH_RELEASE_GITHUB_IDS;
  delete process.env.SELFBENCH_RELEASE_GITHUB_IDS;
  try {
    expect((await request("/api/orgs/acme/repos/evals/data-bugs/releases")).status).toBe(403);
  } finally {
    process.env.SELFBENCH_RELEASE_GITHUB_IDS = configured;
  }
});
