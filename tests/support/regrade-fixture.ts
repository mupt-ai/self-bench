import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { regradeEvaluation } from "../../src/api/routes/regrade.js";
import { evaluationTaskKey } from "../../src/contracts/evaluation.js";
import { scopeOf } from "../../src/contracts/evaluation-scope.js";
import type { TaskLimitEdits } from "../../src/contracts/task-limits.js";
import { updateEvaluation } from "../../src/evaluation/store.js";
import { importTrialOutput } from "../../src/evaluation/trials/import-output.js";
import type { EvaluationInput } from "../../src/evaluation/types.js";
import { taskToml } from "../../src/generation/task/render.js";
import { runnerFixture } from "./evaluation-runner-fixture.js";

const separateToml = taskToml({
  taskId: "decoupled-task",
  difficulty: "medium",
  repo: "example/repo",
  baseCommit: "a".repeat(40),
  sourcePr: 42,
});
const JUDGE = { variables: ["OPENAI_API_KEY"], required: ["OPENAI_API_KEY"] };

/** A finished trial of a run whose trials hold saved files; `judged` gives its task an LLM judge. */
export async function fixture(judged = false, change?: (input: EvaluationInput) => void) {
  const made = await runnerFixture(separateToml, (input) => {
    const [task] = input.tasks;
    if (judged && task) task.judge = JUDGE;
    change?.(input);
  });
  await updateEvaluation(made.store, made.input, made.input.id, (run) => {
    for (const trial of run.trials) {
      trial.status = "completed";
      trial.modelVerified = true;
      trial.apiCostUsd = 0.1;
    }
  });
  await importTrialOutput(
    made.store,
    made.input,
    made.input.id,
    0,
    { files: { "app/feedback.md": "feedback" }, source: "test" },
    "avyay",
  );
  return made;
}

export type Made = Awaited<ReturnType<typeof fixture>>;

/** Calls the regrade route as org 1's member 1; `started` says whether the workflow starts. */
export async function regrade(
  made: Made,
  body: unknown,
  options: {
    started?: boolean;
    current?: EvaluationInput["tasks"];
    userId?: number;
    limits?: TaskLimitEdits;
  } = {},
) {
  const dispatched: EvaluationInput[] = [];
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
    {
      artifacts: made.store,
      vault: made.vault,
      publicUrl: "https://app.selfbench.test",
      env: {},
      regrade: async (input) => {
        dispatched.push(input);
        return options.started ?? true;
      },
    },
    Object.assign(Readable.from([JSON.stringify(body)]), {
      method: "POST",
      headers: { origin: "https://app.selfbench.test", "content-type": "application/json" },
    }) as unknown as IncomingMessage,
    res,
    {
      scope: scopeOf(made.input),
      orgId: 1,
      evaluationId: made.input.id,
      user: { id: options.userId ?? 1, githubId: 1, login: "tester" },
      dataset: {
        select: async () => options.current ?? made.input.tasks,
        limits: async () =>
          new Map(
            made.input.tasks.map((task) => [
              evaluationTaskKey(task.runId, task.taskId),
              options.limits ?? {},
            ]),
          ),
      },
    },
  );
  return { status, body: JSON.parse(payload) as Record<string, unknown>, dispatched };
}

export const create = (made: Made, orgId: number, kind: string) =>
  made.vault.credentials.create(
    orgId,
    { name: kind, kind, auth: "api-key", value: `${kind}-secret` } as never,
    {},
  );
