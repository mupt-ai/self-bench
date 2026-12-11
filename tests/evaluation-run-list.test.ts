import { afterAll, beforeAll, expect, test } from "bun:test";
import { LocalArtifactStore } from "../src/artifacts/index.js";
import { listRuns } from "../src/evaluation/run-list.js";
import {
  initialEvaluation,
  listEvaluations,
  saveEvaluation,
  updateEvaluation,
} from "../src/evaluation/store.js";
import type { EvaluationRun } from "../src/evaluation/types.js";
import { evaluationInput, evaluationServer } from "./support/evaluation-fixture.js";
import { memoryVault } from "./support/evaluation-vault.js";

let server: Awaited<ReturnType<typeof evaluationServer>>;
let scope: { repoId: number };
beforeAll(async () => {
  server = await evaluationServer();
  scope = { repoId: server.repo.id };
});
afterAll(async () => {
  await server.close();
});

async function savedRun(store = server.artifacts, createdAt = new Date().toISOString()) {
  const input = { ...evaluationInput(), repoId: server.repo.id, createdAt };
  const run = initialEvaluation(input, input.modelName);
  const [trial] = run.trials;
  if (!trial) throw new Error("Missing trial");
  trial.log = "harbor output\n".repeat(50);
  trial.steps = [{ id: "step", role: "agent", text: "transcript", tools: [] }];
  trial.artifacts = ["0/solver/task/result.json"];
  await saveEvaluation(store, run);
  return run;
}

const passTrial = (run: EvaluationRun) => {
  const [trial] = run.trials;
  if (trial) Object.assign(trial, { status: "completed", rewards: { reward: 1 } });
};

async function objectReads(work: () => Promise<unknown>): Promise<number> {
  const read = server.artifacts.getByKey.bind(server.artifacts);
  let count = 0;
  server.artifacts.getByKey = async (key) => {
    count += 1;
    return read(key);
  };
  try {
    await work();
  } finally {
    server.artifacts.getByKey = read;
  }
  return count;
}

const listed = async () => (await (await server.request(server.base)).json()).runs;

test("saving writes to Postgres and listing reads Postgres with zero object-storage reads", async () => {
  const first = await savedRun(server.artifacts, "2026-01-01T00:00:00.000Z");
  const second = await savedRun(server.artifacts, "2026-01-02T00:00:00.000Z");
  await updateEvaluation(server.artifacts, scope, first.id, passTrial);

  let runs: EvaluationRun[] = [];
  expect(
    await objectReads(async () => {
      runs = await listed();
    }),
  ).toBe(0);
  expect(runs.map((run) => run.id)).toEqual([second.id, first.id]);
  expect(runs[1]?.revision).toBe(2);
  expect(runs[1]?.trials[0]).toMatchObject({
    status: "completed",
    log: "",
    steps: [],
    artifacts: [],
  });
});

test("a poll with matching ETag returns 304 without reading trial outputs, and invalidates on update", async () => {
  const run = await savedRun();
  const first = await server.request(server.base);
  const tag = first.headers.get("etag") ?? "";
  expect(tag).toMatch(/^"[\w-]{27}"$/);
  expect(first.headers.get("cache-control")).toBe("no-store");
  await first.arrayBuffer();

  const unchanged = await server.request(server.base, { headers: { "if-none-match": tag } });
  expect(unchanged.status).toBe(304);
  expect(unchanged.headers.get("etag")).toBe(tag);
  expect(unchanged.headers.get("cache-control")).toBe("no-store");
  expect(await unchanged.text()).toBe("");
  expect((await listRuns(server.artifacts, scope, tag.slice(1, -1))).runs).toBeUndefined();

  await updateEvaluation(server.artifacts, scope, run.id, passTrial);
  const changed = await server.request(server.base, { headers: { "if-none-match": tag } });
  expect(changed.status).toBe(200);
  expect(changed.headers.get("etag")).not.toBe(tag);
  const { runs } = await changed.json();
  expect(runs.find((entry: EvaluationRun) => entry.id === run.id).trials[0].status).toBe(
    "completed",
  );
  expect((await server.request(server.base, { headers: { "if-none-match": tag } }, 2)).status).toBe(
    404,
  );
});

test("a store without Postgres still lists local snapshot files", async () => {
  const local = new LocalArtifactStore(server.directory);
  await savedRun(local, "2026-01-03T00:00:00.000Z");
  const { tag, runs } = await listRuns(local, scope);
  expect(runs?.length).toBeGreaterThanOrEqual(1);
  expect((await listEvaluations(local, scope)).length).toBeGreaterThanOrEqual(1);
  expect((await listRuns(local, scope, tag)).runs).toBeUndefined();
});

test("saved batches compute progress directly from Postgres runs", async () => {
  const vault = memoryVault();
  const fixture = await evaluationServer(vault);
  try {
    const inputs = [0, 1, 2].map(() => ({ ...evaluationInput(), repoId: fixture.repo.id }));
    const [done, live] = inputs;
    if (!done || !live) throw new Error("Missing inputs");
    const record = {
      id: crypto.randomUUID(),
      orgId: 1,
      scope: { repoId: fixture.repo.id },
      createdAt: new Date().toISOString(),
      signature: "test",
      inputs,
    };
    await vault.batches.insert(record);
    const finished = initialEvaluation(done, done.modelName);
    finished.status = "completed";
    passTrial(finished);
    await saveEvaluation(fixture.artifacts, finished);
    const running = initialEvaluation(live, live.modelName);
    running.status = "running";
    await saveEvaluation(fixture.artifacts, running);

    const { batches } = await (await fixture.request(`${fixture.base}/batches`)).json();
    expect(batches).toEqual([
      await (await fixture.request(`${fixture.base}/batches/${record.id}`)).json(),
    ]);
    expect(
      batches[0].runs.map((run: { status: string; completed: number }) => [
        run.status,
        run.completed,
      ]),
    ).toEqual([
      ["completed", 1],
      ["running", 0],
      ["pending", 0],
    ]);
  } finally {
    await fixture.close();
  }
});
