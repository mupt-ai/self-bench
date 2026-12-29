import { afterAll, beforeAll, expect, test } from "bun:test";
import { settingOf } from "../../src/evaluation/setting.js";
import { getEvaluation, initialEvaluation, saveEvaluation } from "../../src/evaluation/store.js";
// Server processes load Dari's catalog, which names the models Dari serves.
import "../../src/gateway/live-catalog.js";
import { evaluationInput, evaluationServer } from "../support/evaluation-fixture.js";

// A model only a Dari connection served: the curated catalog does not list it.
const TERRA = "openai/gpt-6.1-terra";

let server: Awaited<ReturnType<typeof evaluationServer>>;
beforeAll(async () => {
  server = await evaluationServer();
});
afterAll(async () => {
  await server?.close();
});

test("a run from before runs recorded the name is served by Dari's name; its record and ids stay", async () => {
  const stored = async (input: ReturnType<typeof evaluationInput>) => {
    const run = initialEvaluation({ ...input, repoId: server.repo.id }, input.modelName);
    await saveEvaluation(server.artifacts, run);
    return run;
  };
  const old = await stored({
    ...evaluationInput(),
    model: TERRA,
    modelName: `dari-link/${TERRA}`,
    credentials: {
      modelCredentialId: "dari",
      sandboxCredentialId: "e2b",
      provider: "dari-link",
      auth: "dari-link",
    },
  });
  expect(old.modelLabel).toBe(`dari-link/${TERRA}`);
  const direct = await stored(evaluationInput());
  const listed = (await (await server.request(server.base)).json()) as {
    runs: { id: string; model: string; modelName: string; modelLabel: string }[];
  };
  expect(listed.runs.find((entry) => entry.id === old.id)).toMatchObject({
    model: TERRA,
    modelName: `dari-link/${TERRA}`,
    modelLabel: "GPT-6.1 Terra",
  });
  // A run off a Dari connection keeps the label it recorded.
  expect(listed.runs.find((entry) => entry.id === direct.id)?.modelLabel).toBe("openai/test-model");
  const one = await (await server.request(`${server.base}/${old.id}`)).json();
  expect(one.modelLabel).toBe("GPT-6.1 Terra");
  // The record keeps what the run recorded; releases name it as the API does.
  const record = await getEvaluation(server.artifacts, { repoId: server.repo.id }, old.id);
  expect(record?.modelLabel).toBe(`dari-link/${TERRA}`);
  expect(record && settingOf(record, "codex")?.label).toBe("GPT-6.1 Terra");
});
