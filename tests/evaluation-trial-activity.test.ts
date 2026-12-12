import { expect, test } from "bun:test";
import { initialEvaluation, saveEvaluation } from "../src/evaluation/store.js";
import { evaluationInput, evaluationServer } from "./support/evaluation-fixture.js";

test("live activity is scoped to one trial and never returns transcript or arbitrary event data", async () => {
  const server = await evaluationServer();
  try {
    const input = { ...evaluationInput(), repoId: server.repo.id, id: crypto.randomUUID() };
    const run = initialEvaluation(input, input.modelName);
    run.status = "running";
    const trial = run.trials[0];
    if (!trial) throw new Error("Missing trial");
    Object.assign(trial, {
      status: "running",
      log: "raw solver output",
      activity: { phase: "solving", actions: ["command", "arbitrary event payload"] },
    });
    await saveEvaluation(server.artifacts, run);
    const query = new URLSearchParams({
      activity: "1",
      runId: trial.runId,
      taskId: trial.taskId,
      harness: trial.harness,
    });
    const path = `${server.base}/${input.id}?${query}`;
    const response = await server.request(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ phase: "solving", actions: ["command"] });
    expect((await server.request(path, {}, null)).status).toBe(401);
    expect((await server.request(path, {}, 2)).status).toBe(404);
    query.set("harness", "pi");
    expect((await server.request(`${server.base}/${input.id}?${query}`)).status).toBe(404);
  } finally {
    await server.close();
  }
});
