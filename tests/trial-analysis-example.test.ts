import { expect, test } from "bun:test";
import { initialEvaluation, saveEvaluation } from "../src/evaluation/store.js";
import { saveTrialArtifacts } from "../src/evaluation/trials/artifacts.js";
import { EVENT_FILE, trialEvents } from "../src/evaluation/trials/events.js";
import { evaluationInput, evaluationServer } from "./support/evaluation-fixture.js";

async function python(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn(["python3", "-B", ...args], {
    cwd: new URL("../examples/trial-analysis/", import.meta.url).pathname,
    env: { PATH: process.env.PATH, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(code, err).toBe(0);
  return out;
}

test("offline replay covers partial metrics and matched comparisons", async () => {
  await python(["-m", "unittest"]);
});

test("the Python client compares synthetic trials through authenticated GETs", async () => {
  const f = await evaluationServer();
  try {
    const key = await f.apiKeys.create(f.user.id, { name: "analysis", scope: "read" });
    for (const model of ["a", "b"]) {
      const input = {
        ...evaluationInput(),
        repoId: f.repo.id,
        model,
        modelName: model,
        credentials: {
          modelCredentialId: "key",
          sandboxCredentialId: "box",
          provider: "openai" as const,
        },
      };
      const run = initialEvaluation(input, model);
      run.status = "completed";
      const trial = run.trials[0];
      if (!trial) throw Error("missing trial");
      Object.assign(trial, {
        status: "completed",
        modelVerified: true,
        rewards: { reward: model === "a" ? 1 : 0 },
        apiCostUsd: 0.1,
        tokenUsage: { input: model === "a" ? 20 : 10, output: 0, cacheRead: 0, cacheWrite: 0 },
        agentStartedAt: "2026-01-01T00:00:00Z",
        agentFinishedAt: "2026-01-01T00:00:10Z",
      });
      const path = "agent/trajectory.json";
      const files = new Map([
        [
          path,
          JSON.stringify({
            steps: [
              {
                timestamp: "2026-01-01T00:00:04Z",
                tool_calls: [{ function_name: "Edit", arguments: { path: "x" } }],
              },
            ],
          }),
        ],
      ]);
      trial.artifacts = await saveTrialArtifacts(
        f.artifacts,
        run,
        0,
        new Map([[EVENT_FILE, JSON.stringify(trialEvents(files, new Set([path])))]]),
      );
      await saveEvaluation(f.artifacts, run);
    }
    const out = await python(
      [
        "-c",
        `import json, os, demo
get = demo.reader("avyay", "avyay/repo", os.environ["TEST_ORIGIN"])
data = list(demo.rows(get, "avyay/repo", {}))
print(json.dumps([data, list(demo.compare(data))]))`,
      ],
      { TEST_ORIGIN: f.origin, SELFBENCH_API_KEY: key.secret },
    );
    const [data, pairs] = JSON.parse(out);
    expect(data).toHaveLength(2);
    expect(data[0].firstEditCall).toEqual({ state: "observed", seconds: 4 });
    expect(pairs[0]).toMatchObject({
      matched: 1,
      tokens: { pairs: 1, savedFraction: 0.5 },
      newlyFailing: [["avyay/repo", "run-one", "task-one"]],
    });
  } finally {
    await f.close();
  }
});
