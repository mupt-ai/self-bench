import { expect, test } from "bun:test";
import { scopeOf } from "../src/contracts/evaluation-scope.js";
import { fillCosts } from "../src/evaluation/cost/fill.js";
import { evaluationPrefix, getEvaluation, updateEvaluation } from "../src/evaluation/store.js";
import { runnerFixture } from "./support/evaluation-runner-fixture.js";

const pricing = {
  asOf: "2026-12-23",
  source: "test",
  input: 8,
  output: 40,
  cacheRead: 0.4,
  cacheWrite: 10,
  longContext: [{ from: 272_001, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
};
const log = (usage: Record<string, number>) =>
  `Starting\n${JSON.stringify({ type: "item.completed" })}\n${JSON.stringify({ type: "turn.completed", usage })}\n`;
const USAGE = { input_tokens: 338_912, cached_input_tokens: 255_242, output_tokens: 6325 };

/** A run whose one trial finished with what the gateway counted, and `text` as its Codex log. */
async function finished(text: string, subscription = true) {
  const { store, input } = await runnerFixture(undefined, (draft) => {
    if (subscription && draft.credentials) draft.credentials.subscriptionUserId = 1;
    draft.harnesses = ["codex"];
    draft.pricing = pricing;
  });
  const scope = scopeOf(input);
  const name = "0/solver/trial/agent/codex.txt";
  await store.put(
    `${evaluationPrefix(input, input.id)}artifacts/${name}`,
    Buffer.from(text),
    "text/plain",
  );
  await updateEvaluation(store, scope, input.id, (run) => {
    run.finishedAt = new Date().toISOString();
    Object.assign(run.trials[0] ?? {}, {
      status: "completed",
      rewards: { reward: 1 },
      artifacts: [name],
      tokenUsage: { input: 83_670, output: 6325, cacheRead: 0, cacheWrite: 0 },
    });
  });
  const trial = async () => (await getEvaluation(store, scope, input.id))?.trials[0];
  return { fill: () => fillCosts(store, scope, input.id), trial };
}

test("a subscription trial gets its list-price cost from its Codex log, once", async () => {
  const { fill, trial } = await finished(log(USAGE));
  expect(await fill()).toEqual({ filled: [0], skipped: [] });
  const filled = await trial();
  // 83,670 at $8, 255,242 cached at $0.40 and 6,325 out at $40 a million: never the long-context
  // rates, which the total of many calls would otherwise reach.
  expect(filled?.apiCostUsd).toBeCloseTo(1.0244568, 6);
  expect(filled).toMatchObject({
    costSource: "reference-rates",
    rewards: { reward: 1 },
    tokenUsage: { input: 83_670, output: 6325, cacheRead: 255_242, cacheWrite: 0 },
  });
  expect(filled?.billedCostUsd).toBeUndefined();
  expect(await fill()).toEqual({ filled: [], skipped: [] });
});

test.each([
  ["disagrees with the gateway", log({ ...USAGE, output_tokens: 6000 })],
  ["was cut off", "Starting\n"],
])("a trial whose log %s keeps no cost", async (_, text) => {
  const { fill, trial } = await finished(text);
  expect(await fill()).toEqual({ filled: [], skipped: [0] });
  expect((await trial())?.apiCostUsd).toBeUndefined();
});

test("a run on an API key is refused: its costs come from the gateway alone", async () => {
  const { fill } = await finished(log(USAGE), false);
  await expect(fill()).rejects.toThrow("private subscription");
});
