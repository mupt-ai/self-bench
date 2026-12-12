import { expect, test } from "bun:test";
import { cancelEvaluation } from "../src/evaluation/cancel.js";
import { startEvaluation } from "../src/evaluation/lifecycle.js";
import { getEvaluation } from "../src/evaluation/store.js";
import { executeTrial } from "../src/evaluation/trials/runner.js";
import { testGateway } from "./support/evaluation-gateway.js";
import { runnerFixture } from "./support/evaluation-runner-fixture.js";
import { createFakeTaskEnv } from "./support/fake-task-env.js";

test("cancelling a running trial preserves its diagnostic checkpoint without changing the verdict", async () => {
  const { store, input, vault } = await runnerFixture();
  await startEvaluation(store, input);
  const abort = new AbortController();
  await Promise.allSettled([
    executeTrial(store, input, 0, {
      env: {},
      vault,
      gateway: testGateway(),
      pollMs: 5,
      progressMs: 0,
      signal: abort.signal,
      taskEnvFactory: createFakeTaskEnv({
        onExec: async (command, options) => {
          if (!command.includes("codex exec")) return { stdout: "", stderr: "", exitCode: 0 };
          options.onOutput?.("stdout", "Started solver diagnostics\n");
          for (let attempt = 0; attempt < 100; attempt++) {
            const trial = (await getEvaluation(store, input, input.id))?.trials[0];
            if (trial?.log.includes("Started solver diagnostics")) break;
            await Bun.sleep(5);
          }
          await cancelEvaluation(store, input, input.id, "tester", async () => abort.abort());
          throw abort.signal.reason;
        },
      }).factory,
    }),
  ]);
  const run = await getEvaluation(store, input, input.id);
  expect(run?.error).toBe("Cancelled by tester.");
  expect(run?.trials[0]?.error).toBe("Cancelled before this trial completed");
  expect(run?.trials[0]?.log).toContain("Started solver diagnostics");
});
