import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  evaluateRubric,
  isValidReward,
  parseRubricFile,
  trialPassed,
  trialScore,
} from "../src/contracts/scoring.js";
import { eligibleTrial } from "../src/evaluation/eligible.js";
import { resultsReport } from "../src/evaluation/results-report.js";
import { getEvaluation } from "../src/evaluation/store.js";
import { taskToml } from "../src/generation/task/render.js";
import { HARBOR_VERSION } from "../src/harnesses/harbor/command.js";
import type { runCommand } from "../src/lib/process.js";
import { buildRelease } from "../src/public/release-build.js";
import { resultsBySetting } from "../src/public/release-results.js";
import { testGateway } from "./support/evaluation-gateway.js";
import { runEvaluation } from "./support/evaluation-run.js";
import { runnerFixture } from "./support/evaluation-runner-fixture.js";

const separateToml = taskToml({
  taskId: "rubric-task",
  difficulty: "medium",
  repo: "example/repo",
  baseCommit: "b".repeat(40),
  sourcePr: 7,
});

test("scalar and rubric contract parses weighted criteria, accepts [0,1] eligibility, and reports meanScore", async () => {
  const { store, input, vault } = await runnerFixture(separateToml);
  const tag = `${input.id}/0`;
  const command: typeof runCommand = async (_name, args) => {
    if (args[0] === "--version") return { stdout: HARBOR_VERSION, stderr: "", exitCode: 0 };
    if (args[0] === "run") {
      const trialDir = join(args[args.indexOf("--jobs-dir") + 1] ?? "", "solver", "task__solve");
      await mkdir(join(trialDir, "artifacts"), { recursive: true });
      await mkdir(join(trialDir, "agent"), { recursive: true });
      await writeFile(join(trialDir, "artifacts", "manifest.json"), "[]");
      await writeFile(
        join(trialDir, "agent", "trajectory.json"),
        JSON.stringify({
          agent: { model_name: input.modelName },
          steps: [
            {
              step_id: 1,
              source: "agent",
              model_name: input.modelName,
              metrics: { prompt_tokens: 100, completion_tokens: 50 },
            },
          ],
        }),
      );
      await writeFile(
        join(trialDir, "result.json"),
        JSON.stringify({
          task_name: "selfbench/rubric-task",
          verifier_result: null,
          exception_info: null,
        }),
      );
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    const gradeDir = join(
      args[args.indexOf("--trials-dir") + 1] ?? "",
      args[args.indexOf("--trial-name") + 1] ?? "",
    );
    await mkdir(join(gradeDir, "verifier"), { recursive: true });
    await writeFile(
      join(gradeDir, "verifier", "rubric.json"),
      JSON.stringify({
        passThreshold: 0.8,
        criteria: [
          { id: "correctness", weight: 3, score: 1 },
          { id: "style", weight: 1, score: 0.5, detail: "minor lint issue" },
        ],
      }),
    );
    await writeFile(
      join(gradeDir, "result.json"),
      JSON.stringify({
        verifier_result: { rewards: { reward: 0, patch_applied: 1, setup_completed: 1 } },
        exception_info: null,
      }),
    );
    return { stdout: "", stderr: "", exitCode: 0 };
  };

  await runEvaluation(store, input, {
    env: {},
    vault,
    command,
    gateway: testGateway(
      { [tag]: { costUsd: 0.01, complete: true } },
      {
        [tag]: [
          {
            model: input.modelName,
            calls: 1,
            input: 100,
            output: 50,
            cacheRead: 0,
            cacheWrite: 0,
          },
        ],
      },
    ),
  });

  const run = await getEvaluation(store, input, input.id);
  const trial = run?.trials[0];
  expect(trial?.rubric).toMatchObject({ score: 0.875, passThreshold: 0.8, passed: true });
  expect(trial?.rewards).toMatchObject({
    reward: 0.875,
    "rubric:correctness": 1,
    "rubric:style": 0.5,
  });
  expect(trial && trialPassed(trial)).toBe(true);
  expect(trial && trialScore(trial)).toBe(0.875);
  expect(trial && eligibleTrial(trial)).toBe(true);

  if (!run) throw new Error("expected saved run");
  const report = resultsReport(
    resultsBySetting([run]),
    input.tasks.map(({ runId, taskId }) => ({ runId, taskId })),
  );
  expect(report.configurations[0]).toMatchObject({
    passed: 1,
    scored: 1,
    passRate: 100,
    meanScore: 87.5,
  });
  expect(report.taskResults[0]?.results[0]).toMatchObject({ passed: true, score: 0.875 });

  // Public release scoring honors the rubric's pass verdict even when score < 1.
  const taskKey = JSON.stringify([input.tasks[0]?.runId, input.tasks[0]?.taskId]);
  const built = buildRelease(
    {
      tasks: [
        {
          key: taskKey,
          runId: input.tasks[0]?.runId ?? "",
          taskId: input.tasks[0]?.taskId ?? "",
          state: "accepted",
          runnable: true,
        },
      ],
      runs: [run],
      credentials: new Map([[input.credentials?.modelCredentialId ?? "", { auth: "api-key" }]]),
      everReleased: new Set(),
    },
    [report.configurations[0]?.key ?? ""],
    {
      repository: { id: 1, fullName: "example/repo" },
      publisher: { login: "avyay", kind: "user" },
    },
  );
  expect(built.payload.settings[0]).toMatchObject({ tasks: 1, passed: 1, accuracy: 100 });
});

test("scoring contract validates boundaries and rejects malformed rubrics", () => {
  expect(isValidReward(0)).toBe(true);
  expect(isValidReward(0.42)).toBe(true);
  expect(isValidReward(1)).toBe(true);
  expect(isValidReward(-1)).toBe(false);
  expect(isValidReward(1.1)).toBe(false);
  expect(isValidReward(Number.NaN)).toBe(false);

  expect(parseRubricFile("not json")).toBeUndefined();
  expect(parseRubricFile(JSON.stringify({ criteria: [] }))).toBeUndefined();
  expect(
    parseRubricFile(
      JSON.stringify({
        passThreshold: 0.7,
        criteria: [
          { id: "a", score: 0.6 },
          { id: "b", score: 0.8 },
        ],
      }),
    ),
  ).toMatchObject({ score: 0.7, passed: true });

  expect(() => evaluateRubric([])).toThrow("at least one criterion");
  expect(() => evaluateRubric([{ id: "a", weight: 0, score: 1 }])).toThrow("positive");
  expect(() =>
    evaluateRubric([
      { id: "dup", weight: 1, score: 1 },
      { id: "dup", weight: 1, score: 0 },
    ]),
  ).toThrow("Duplicate");
});
