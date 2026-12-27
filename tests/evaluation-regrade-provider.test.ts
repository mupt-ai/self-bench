import { expect, test } from "bun:test";
import { getEvaluation } from "../src/evaluation/store.js";
import { gradeTrial } from "../src/evaluation/trials/grade.js";
import { createFakeTaskEnv } from "./support/fake-task-env.js";
import { create, fixture, regrade } from "./support/regrade-fixture.js";

test("a sandbox credential of another provider moves grading there", async () => {
  const made = await fixture();
  const daytona = await create(made, 1, "daytona");
  const accepted = await regrade(made, { sandboxCredentialId: daytona.id });
  expect(accepted.status).toBe(202);
  const [input] = accepted.dispatched;
  expect(input?.sandbox).toBe("daytona");
  // The worker refuses a grade that differs from the reservation, so the batch moves with it.
  const batch = await made.vault.batches.find(made.input.batchId ?? "");
  expect(batch?.inputs[0]?.sandbox).toBe("daytona");

  if (!input) throw new Error("not dispatched");
  const fake = createFakeTaskEnv({ files: { "/logs/verifier/reward.txt": "1\n" } });
  const used: string[] = [];
  await gradeTrial(made.store, input, 0, {
    env: {},
    vault: made.vault,
    taskEnvFactory: (environment) => {
      used.push(environment);
      return fake.factory(environment);
    },
  });
  const run = await getEvaluation(made.store, made.input, made.input.id);
  expect(used).toContain("daytona");
  expect(used).not.toContain(made.input.sandbox);
  expect(run?.trials[0]?.rewards).toEqual({ reward: 1 });
  // The run still says where its solver ran.
  expect(run?.sandbox).toBe(made.input.sandbox);
});
