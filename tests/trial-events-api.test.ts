import { expect, test } from "bun:test";
import { gatewayRequests } from "../src/db/gateway-schema.js";
import { initialEvaluation, saveEvaluation } from "../src/evaluation/store.js";
import { saveTrialArtifacts } from "../src/evaluation/trials/artifacts.js";
import { EVENT_FILE, trialEvents } from "../src/evaluation/trials/events.js";
import { evaluationInput, evaluationServer } from "./support/evaluation-fixture.js";

test("read keys can page a visible trial without crossing repositories, tenants or judge calls", async () => {
  const f = await evaluationServer();
  try {
    const key = await f.apiKeys.create(f.user.id, { name: "reader", scope: "read" });
    const input = { ...evaluationInput(), repoId: f.repo.id };
    const run = initialEvaluation(input, input.modelName);
    const trial = run.trials[0];
    if (!trial) throw Error("no trial");
    run.status = "completed";
    trial.status = "completed";
    const path = `${f.base}/${run.id}/trials/0/events`;
    const read = (suffix = "") =>
      f.request(path + suffix, { headers: { authorization: `Bearer ${key.secret}` } }, null);
    const file = "solver/task/agent/trajectory.json";
    const files = new Map([
      [
        file,
        JSON.stringify({
          steps: [
            {
              metrics: { prompt_tokens: 3 },
              tool_calls: [
                { function_name: "Edit", arguments: { file_path: "x", body: "hidden" } },
              ],
            },
          ],
        }),
      ],
    ]);
    files.set(EVENT_FILE, JSON.stringify(trialEvents(files, new Set([file]))));
    trial.artifacts = await saveTrialArtifacts(f.artifacts, run, 0, files);
    await saveEvaluation(f.artifacts, run);
    expect((await f.request(path, {}, null)).status).toBe(401);
    expect((await f.request(path, {}, 2)).status).toBe(404);
    expect((await f.request(path.replace("/repo/", "/other/"))).status).toBe(404);
    expect((await f.request(path.replace("/0/", "/9/"))).status).toBe(404);
    for (const suffix of ["?limit=0", "?limit=501", "?offset=-1", "?stream=bad"])
      expect((await read(suffix)).status).toBe(400);
    const first = await read("?limit=1");
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(await first.json()).toEqual({
      source: "atif",
      coverage: "recorded",
      nextOffset: 1,
      events: [{ kind: "usage", promptTokens: 3 }],
    });
    expect(await (await read("?offset=1")).json()).toEqual({
      source: "atif",
      coverage: "recorded",
      events: [{ kind: "tool", tool: "Edit", path: "x", signature: 0 }],
    });
    for (const [i, model] of ["a", "b", "judge", "other"].entries()) {
      await f.db.insert(gatewayRequests).values({
        requestId: `private-${i}`,
        orgId: f.repo.orgId + (i === 3 ? 1 : 0),
        model,
        credentialId: "private",
        tags: { trial: `${run.id}/0`, ...(i === 2 ? { judge: "true" } : {}) },
        status: "completed",
        inputTokens: 12,
      });
    }
    const page = await (await read("?stream=gateway&limit=1")).json();
    expect(page.nextOffset).toBe(1);
    expect(page.events[0]).toMatchObject({ model: "a", input: 12, output: null });
    expect(JSON.stringify(page)).not.toContain("private");
    const rest = await (await read("?stream=gateway&offset=1")).json();
    expect(rest.events.map((e: { model: string }) => e.model)).toEqual(["b"]);
    expect(await f.tasks.deleteTask(f.repo.id, trial.runId, trial.taskId)).toBe("deleted");
    expect((await read()).status).toBe(404);
    expect((await read("?stream=gateway")).status).toBe(404);
  } finally {
    await f.close();
  }
});
test("old runs never claim complete event history", async () => {
  const f = await evaluationServer();
  try {
    for (const legacy of ["missing", "artifact", "steps"]) {
      const input = { ...evaluationInput(), repoId: f.repo.id };
      const run = initialEvaluation(input, input.modelName);
      const trial = run.trials[0];
      if (!trial) throw Error("no trial");
      if (legacy === "steps")
        trial.steps = [
          {
            id: "123",
            role: "agent",
            text: "private",
            tools: [{ name: "read", id: "a", input: "private", output: "private" }],
          },
        ];
      if (legacy === "artifact")
        trial.artifacts = await saveTrialArtifacts(
          f.artifacts,
          run,
          0,
          new Map([
            ["solver/task/agent/trajectory.json", '{"steps":[{"metrics":{"prompt_tokens":4}}]}'],
          ]),
        );
      await saveEvaluation(f.artifacts, run);
      const page = await (await f.request(`${f.base}/${run.id}/trials/0/events`)).json();
      expect(page.coverage).toBe(legacy === "missing" ? "unknown" : "partial");
      if (legacy === "steps")
        expect(page).toEqual({
          source: "steps",
          coverage: "partial",
          events: [{ kind: "tool", tool: "read", signature: 0 }],
        });
      expect(page.events.length).toBe(legacy === "missing" ? 0 : 1);
    }
  } finally {
    await f.close();
  }
});
