import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { parse } from "smol-toml";
import { regradeEvaluation } from "../src/api/routes/regrade.js";
import { scopeOf } from "../src/contracts/evaluation-scope.js";
import { startEvaluation } from "../src/evaluation/lifecycle.js";
import { getEvaluation, updateEvaluation } from "../src/evaluation/store.js";
import { gradeTrial } from "../src/evaluation/trials/grade.js";
import { executeTrial } from "../src/evaluation/trials/runner.js";
import { taskToml } from "../src/generation/task/render.js";
import { HARBOR_VERSION } from "../src/harnesses/harbor/command.js";
import type { runCommand } from "../src/lib/process.js";
import { testGateway } from "./support/evaluation-gateway.js";
import { runEvaluation } from "./support/evaluation-run.js";
import { runnerFixture } from "./support/evaluation-runner-fixture.js";

const separateToml = taskToml({
  taskId: "decoupled-task",
  difficulty: "medium",
  repo: "example/repo",
  baseCommit: "a".repeat(40),
  sourcePr: 42,
});

const SAMPLE_PATCH =
  "diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-old\n+new\n";

async function writeSolverOutputs(jobsDir: string, secret = ""): Promise<void> {
  const trialDir = join(jobsDir, "solver", "task__solve");
  await mkdir(join(trialDir, "artifacts", "opt", "selfbench"), { recursive: true });
  await writeFile(join(trialDir, "artifacts", "opt", "selfbench", "agent.patch"), SAMPLE_PATCH);
  await writeFile(join(trialDir, "artifacts", "opt", "selfbench", "agent-base"), "tree1\ntree2\n");
  await writeFile(
    join(trialDir, "artifacts", "manifest.json"),
    JSON.stringify([
      {
        source: "/opt/selfbench/agent.patch",
        destination: "artifacts/opt/selfbench/agent.patch",
        status: "collected",
        type: "file",
      },
    ]),
  );
  await writeFile(
    join(trialDir, "result.json"),
    JSON.stringify({
      task_name: "selfbench/decoupled-task",
      verifier_result: null,
      exception_info: null,
      agent_execution: { started_at: "2026-01-01T00:00:00Z", finished_at: "2026-01-01T00:01:00Z" },
      ...(secret ? { debug: secret } : {}),
    }),
  );
  await writeFile(join(trialDir, "config.json"), '{"secret":"must-never-be-archived"}');
}

test("separate-verifier trial decouples solve from grade, persists agent.patch, and isolates verifier network", async () => {
  const { store, input, vault } = await runnerFixture(separateToml);
  const invocations: (readonly string[])[] = [];
  let restoredPatch = "";
  let verifierConfig: Record<string, unknown> = {};

  const command: typeof runCommand = async (_name, args, options) => {
    if (args[0] === "--version") return { stdout: HARBOR_VERSION, stderr: "", exitCode: 0 };
    invocations.push(args);
    if (args[0] === "run") {
      expect(args).toContain("--disable-verification");
      await writeSolverOutputs(
        args[args.indexOf("--jobs-dir") + 1] ?? "",
        options?.env?.OPENAI_API_KEY ?? "",
      );
      return { stdout: "solve ok\n", stderr: "", exitCode: 0 };
    }
    expect(args.slice(0, 2)).toEqual(["trials", "regrade"]);
    const current = (await getEvaluation(store, input, input.id))?.trials[0];
    expect(current?.status).toBe("running");
    expect(current?.activity?.phase).toBe("grading");
    const sourceDir = args[2] ?? "";
    const taskPath = args[args.indexOf("--task-path") + 1] ?? "";
    const gradeDir = join(
      args[args.indexOf("--trials-dir") + 1] ?? "",
      args[args.indexOf("--trial-name") + 1] ?? "",
    );
    restoredPatch = await readFile(
      join(sourceDir, "artifacts", "opt", "selfbench", "agent.patch"),
      "utf8",
    );
    expect(await readFile(join(sourceDir, "result.json"), "utf8")).not.toContain("sbk_");
    verifierConfig = parse(await readFile(join(taskPath, "task.toml"), "utf8")).verifier as Record<
      string,
      unknown
    >;
    await mkdir(join(gradeDir, "verifier"), { recursive: true });
    await writeFile(join(gradeDir, "verifier", "test-stdout.txt"), "all tests passed\n");
    await writeFile(
      join(gradeDir, "result.json"),
      JSON.stringify({
        verifier_result: { rewards: { reward: 1, patch_applied: 1 } },
        exception_info: null,
      }),
    );
    return { stdout: "grade ok\n", stderr: "", exitCode: 0 };
  };

  await runEvaluation(store, input, { env: {}, vault, command, pollMs: 5, progressMs: 0 });
  expect(invocations).toHaveLength(2);
  expect(restoredPatch).toBe(SAMPLE_PATCH);
  expect(verifierConfig).toMatchObject({
    network_mode: "no-network",
    environment: { network_mode: "no-network" },
  });
  const run = await getEvaluation(store, input, input.id);
  expect(run?.status).toBe("completed");
  const trial = run?.trials[0];
  expect(trial?.rewards).toEqual({ reward: 1, patch_applied: 1 });
  expect(trial?.solverArchiveKey).toContain("/solver/0.tar.gz");
  expect(trial?.gradedAt).toBeTruthy();
  expect(trial?.artifacts).toContain("0/agent.patch");
  expect(trial?.artifacts.some((name) => name.endsWith("config.json"))).toBe(false);
  expect(trial?.log).toContain("all tests passed");
});

test("verifier crash preserves solver artifacts so re-grade succeeds without re-running solver or needing model key", async () => {
  const { store, input, vault } = await runnerFixture(separateToml);
  await startEvaluation(store, input);

  let solveCalls = 0;
  let gradeCalls = 0;
  const command: typeof runCommand = async (_name, args) => {
    if (args[0] === "--version") return { stdout: HARBOR_VERSION, stderr: "", exitCode: 0 };
    if (args[0] === "run") {
      solveCalls += 1;
      await writeSolverOutputs(args[args.indexOf("--jobs-dir") + 1] ?? "");
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    gradeCalls += 1;
    if (gradeCalls === 1) return { stdout: "", stderr: "OOMKilled", exitCode: 137 };
    const gradeDir = join(
      args[args.indexOf("--trials-dir") + 1] ?? "",
      args[args.indexOf("--trial-name") + 1] ?? "",
    );
    await mkdir(join(gradeDir, "verifier"), { recursive: true });
    await writeFile(
      join(gradeDir, "result.json"),
      JSON.stringify({ verifier_result: { rewards: { reward: 1 } }, exception_info: null }),
    );
    return { stdout: "", stderr: "", exitCode: 0 };
  };

  const outcome = await executeTrial(store, input, 0, {
    env: {},
    vault,
    gateway: testGateway(),
    command,
  });
  expect(outcome.needsGrading).toBe(true);
  await gradeTrial(store, input, 0, { env: {}, vault, gateway: testGateway(), command });
  expect((await getEvaluation(store, input, input.id))?.trials[0]?.status).toBe("failed");

  // Delete the solver model key; re-grading still succeeds using only the sandbox credential.
  await vault.credentials.remove(1, input.credentials?.modelCredentialId ?? "");
  await gradeTrial(store, input, 0, { env: {}, vault, gateway: testGateway(), command });

  const recovered = await getEvaluation(store, input, input.id);
  expect(solveCalls).toBe(1);
  expect(gradeCalls).toBe(2);
  expect(recovered?.trials[0]?.status).toBe("completed");
  expect(recovered?.trials[0]?.error).toBeUndefined();
  expect(recovered?.trials[0]?.rewards).toEqual({ reward: 1 });

  // A failing on-demand re-grade of an already-completed trial preserves its completed score.
  await expect(
    gradeTrial(store, input, 0, {
      env: {},
      vault,
      gateway: testGateway(),
      command: async (_name, args) =>
        args[0] === "--version"
          ? { stdout: HARBOR_VERSION, stderr: "", exitCode: 0 }
          : { stdout: "", stderr: "transient crash", exitCode: 137 },
    }),
  ).rejects.toThrow("Harbor regrade did not produce a trial result");
  const preserved = await getEvaluation(store, input, input.id);
  expect(preserved?.trials[0]?.status).toBe("completed");
  expect(preserved?.trials[0]?.rewards).toEqual({ reward: 1 });
});

test("verifier timeout during regrade records reward 0 and verifierTimedOut despite exit code 1", async () => {
  const { store, input, vault } = await runnerFixture(separateToml);
  const command: typeof runCommand = async (_name, args) => {
    if (args[0] === "--version") return { stdout: HARBOR_VERSION, stderr: "", exitCode: 0 };
    if (args[0] === "run") {
      await writeSolverOutputs(args[args.indexOf("--jobs-dir") + 1] ?? "");
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    const gradeDir = join(
      args[args.indexOf("--trials-dir") + 1] ?? "",
      args[args.indexOf("--trial-name") + 1] ?? "",
    );
    await mkdir(gradeDir, { recursive: true });
    await writeFile(
      join(gradeDir, "result.json"),
      JSON.stringify({
        verifier_result: null,
        exception_info: { exception_type: "VerifierTimeoutError", exception_message: "timed out" },
      }),
    );
    return { stdout: "", stderr: "timeout", exitCode: 1 };
  };

  await runEvaluation(store, input, { env: {}, vault, command });
  const run = await getEvaluation(store, input, input.id);
  expect(run?.status).toBe("completed");
  expect(run?.trials[0]?.verifierTimedOut).toBe(true);
  expect(run?.trials[0]?.rewards).toEqual({ reward: 0 });
});

test("regrade route dispatches regradable trials and rejects trials without solver archives", async () => {
  const { store, input, vault } = await runnerFixture(separateToml);
  const invoke = async (
    body: string,
    regrade: (i: typeof input, idx: number[]) => Promise<boolean>,
  ) => {
    const req = Object.assign(Readable.from([body]), {
      method: "POST",
      headers: { origin: "https://app.selfbench.test", "content-type": "application/json" },
    }) as unknown as IncomingMessage;
    let status = 0;
    let payload = "";
    const res = {
      writeHead: (code: number) => {
        status = code;
        return res;
      },
      end: (chunk?: string) => {
        payload = String(chunk ?? "");
      },
    } as unknown as ServerResponse;
    await regradeEvaluation(
      { artifacts: store, vault, publicUrl: "https://app.selfbench.test", regrade },
      req,
      res,
      {
        scope: scopeOf(input),
        orgId: 1,
        evaluationId: input.id,
        user: { id: 1, githubId: 1, login: "tester" },
      },
    );
    return { status, body: JSON.parse(payload) as Record<string, unknown> };
  };

  const started: number[][] = [];
  expect(
    (
      await invoke("", async (_i, idx) => {
        started.push(idx);
        return true;
      })
    ).status,
  ).toBe(409);

  await updateEvaluation(store, input, input.id, (run) => {
    if (run.trials[0]) {
      run.trials[0].solverArchiveKey = "evaluations/1/solver/0.tar.gz";
      run.trials[0].status = "running";
    }
  });
  expect(
    (
      await invoke(JSON.stringify({ trials: [0] }), async (_i, idx) => {
        started.push(idx);
        return true;
      })
    ).status,
  ).toBe(409);

  await updateEvaluation(store, input, input.id, (run) => {
    if (run.trials[0]) run.trials[0].status = "failed";
  });
  // Overlapping regrade returns 409 instead of falsely reporting 202.
  expect((await invoke(JSON.stringify({ trials: [0] }), async () => false)).status).toBe(409);
  const after = await invoke(JSON.stringify({ trials: [0] }), async (_i, idx) => {
    started.push(idx);
    return true;
  });
  expect(after.status).toBe(202);
  expect(after.body).toEqual({ id: input.id, trials: [0] });
  expect(started).toEqual([[0]]);
});
