import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "smol-toml";
import { getEvaluation } from "../src/evaluation/store.js";
import { gatewayTrial } from "../src/evaluation/trials/gateway.js";
import { solverTrialOptions } from "../src/evaluation/trials/solver-arguments.js";
import type { EvaluationInput } from "../src/evaluation/types.js";
import { runEvaluation } from "./support/evaluation-run.js";
import { runnerFixture } from "./support/evaluation-runner-fixture.js";
import { createFakeTaskEnv } from "./support/fake-task-env.js";

test.each([
  ["meta", "muse-login", "muse-code", {}, ["api.meta.ai"]],
  ["meta", "api-key", "muse-code", { META_API_KEY: "test-key" }, ["api.meta.ai"]],
  [
    "dari",
    "api-key",
    "pi",
    { OPENAI_BASE_URL: "https://router.dari.test/v1" },
    ["router.dari.test"],
  ],
] as const)(
  "a direct %s %s trial grants only its vendor's hosts",
  (provider, auth, harness, env, hosts) => {
    const input = {
      modelName: provider === "dari" ? "dari/routing" : `${provider}/model`,
      credentials: { provider, auth },
    } as EvaluationInput;
    const trial = gatewayTrial(input, harness, input.modelName, env);
    expect(trial.extraAllowedHosts).toEqual([...hosts]);
    const options = solverTrialOptions("task", "jobs", trial, "modal", trial.extraAllowedHosts);
    expect(options.extraAllowedHosts).toEqual([...hosts]);
  },
);

test("a historical bundle is backfilled for execution without changing the stored artifact", async () => {
  const { store, input, vault } = await runnerFixture(
    '[agent]\nnetwork_mode = "allowlist"\nallowed_hosts = ["openai.com", "*.openai.com", "chatgpt.com", "*.chatgpt.com"]\n[environment]\nnetwork_mode = "public"\n[verifier]\nnetwork_mode = "public"\n',
  );
  const key = input.tasks[0]?.bundleKey ?? "";
  const before = await store.getByKey(key);
  let solved = false;
  const fake = createFakeTaskEnv({
    files: { "/logs/verifier/reward.txt": "1\n" },
    onStart: async (opts) => {
      const taskDir = join(opts.source.contextDir, "..");
      const prepared = parse(await readFile(join(taskDir, "task.toml"), "utf8"));
      expect(prepared.agent).toMatchObject({ network_mode: "allowlist", allowed_hosts: [] });
      expect(prepared.environment).toEqual({ network_mode: "public" });
      expect(prepared.verifier).toMatchObject({ network_mode: "allowlist" });
      expect(prepared.verifier).toHaveProperty(
        "allowed_hosts",
        expect.arrayContaining(["registry.npmjs.org"]),
      );
      solved = true;
    },
  });
  await runEvaluation(store, input, { env: {}, vault, taskEnvFactory: fake.factory });
  expect(solved).toBe(true);
  const solves = fake.starts.flatMap((start) =>
    start.execs.filter((exec) => exec.command.includes("codex exec")),
  );
  expect(solves.map((exec) => exec.network)).toEqual([
    { mode: "allowlist", allowedHosts: ["api.selfbench.test"] },
  ]);
  expect((await getEvaluation(store, input, input.id))?.status).toBe("completed");
  expect(await store.getByKey(key)).toEqual(before);
});
