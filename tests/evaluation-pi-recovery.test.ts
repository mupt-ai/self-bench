import { expect, test } from "bun:test";
import { classifyTrialFailure } from "../src/evaluation/failure-classifier.js";
import { getEvaluation } from "../src/evaluation/store.js";
import { taskToml } from "../src/generation/task/render.js";
import { failureMessage } from "../src/lib/transport.js";
import { runEvaluation } from "./support/evaluation-run.js";
import { runnerFixture } from "./support/evaluation-runner-fixture.js";
import { createFakeTaskEnv, seedAgentPatch } from "./support/fake-task-env.js";

// Exercise the workflow, Postgres store, native runner, solver archive, and separate verifier.
// Only the sandbox and model gateway are stand-ins.
async function check(fault: "once" | "persistent" | "paid" | "permanent") {
  const { store, input, vault } = await runnerFixture(
    taskToml({
      taskId: "docs",
      difficulty: "medium",
      repo: "acme/sdk",
      baseCommit: "a".repeat(40),
      sourcePr: 42,
    }),
    (input) => {
      input.harnesses = ["pi"];
    },
  );
  let calls = 0;
  let setups = 0;
  const fake = createFakeTaskEnv({
    onStart(options, files) {
      if (options.source.taskName.endsWith("-verifier"))
        files.set("/logs/verifier/reward.txt", Buffer.from("1\n"));
    },
    onExec(command, _, files) {
      if (command.includes("mkdir -p /logs/agent /logs/artifacts")) {
        setups++;
        if (fault === "permanent") throw new Error("permission denied");
        if (fault === "persistent" || (fault === "once" && setups === 1))
          throw new TypeError("fetch failed");
      }
      if (command.includes("pi --print")) {
        calls++;
        if (fault === "paid") throw new TypeError("fetch failed");
        seedAgentPatch(files, "patch");
      }
      return undefined;
    },
  });
  await runEvaluation(store, input, { env: {}, vault, taskEnvFactory: fake.factory });
  const trial = (await getEvaluation(store, input, input.id))?.trials[0];
  expect(fake.starts.every((s) => s.closed)).toBe(true);
  return { trial, calls, setups, starts: fake.starts };
}

test("a dropped Pi setup connection recovers with one fresh sandbox and one paid command", async () => {
  const { trial, calls, setups, starts } = await check("once");
  expect(setups).toBe(2);
  expect(calls).toBe(1);
  expect(starts).toHaveLength(3);
  expect(starts[1]?.options.network).toEqual(starts[0]?.options.network);
  expect(trial?.log).toContain("retrying once in a fresh sandbox");
  expect(trial?.status).toBe("completed");
  expect(trial?.rewards.reward).toBe(1);
  expect(trial?.solverArchiveKey).toBeTruthy();
});

test("a persistent setup outage is unscored and bounded", async () => {
  const { trial, calls, setups, starts } = await check("persistent");
  expect(setups).toBe(2);
  expect(starts).toHaveLength(2);
  expect(calls).toBe(0);
  expect(trial?.status).toBe("failed");
  expect(trial?.rewards).toEqual({});
  expect(trial?.solverArchiveKey).toBeUndefined();
  expect(trial?.error).toContain("preparing log folders: fetch failed");
  expect(
    classifyTrialFailure({
      outcome: "failed",
      phase: "solve",
      solverStarted: true,
      error: trial?.error ?? "",
    }),
  ).toBe("infra_transient");
});

test("never repeat an ambiguous Pi launch or a permanent setup error", async () => {
  for (const mode of ["paid", "permanent"] as const) {
    const { trial, calls, starts } = await check(mode);
    expect(starts).toHaveLength(1);
    expect(calls).toBe(mode === "paid" ? 1 : 0);
    expect(trial?.status).toBe("failed");
    expect(trial?.rewards).toEqual({});
  }
});

test("a dropped request is still an outage once its message names the cause", () => {
  const error = failureMessage(new TypeError("fetch failed", { cause: { code: "EAI_AGAIN" } }));
  expect(error).toBe("fetch failed (EAI_AGAIN)");
  expect(
    classifyTrialFailure({ outcome: "failed", phase: "solve", solverStarted: true, error }),
  ).toBe("infra_transient");
});
