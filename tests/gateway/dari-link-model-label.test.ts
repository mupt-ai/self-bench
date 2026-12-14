import { afterAll, beforeAll, expect, test } from "bun:test";
import type { CredentialInfo } from "../../src/db/credentials.js";
import { settingOf } from "../../src/evaluation/setting.js";
import { getEvaluation, initialEvaluation, saveEvaluation } from "../../src/evaluation/store.js";
// Server processes load Dari's catalog, which names the models Dari serves.
import "../../src/gateway/live-catalog.js";
import { GPT, startDariLink } from "../support/dari-link.js";
import { evaluationInput } from "../support/evaluation-fixture.js";

// A model only the Dari connection serves: the curated catalog does not list it.
const TERRA = "openai/gpt-6.1-terra";

let link: Awaited<ReturnType<typeof startDariLink>>;
let dari: CredentialInfo | undefined;
beforeAll(async () => {
  link = await startDariLink({ models: [GPT, TERRA] });
  expect((await link.connect()).status).toBe(201);
  dari = (await link.list()).credentials.find((entry) => entry.auth === "dari-link");
}, 60_000);
afterAll(async () => {
  await link?.server.close();
  await link?.dari.stop();
});

test("a run on a Dari connection records the model's name, not the connection's route", async () => {
  if (!dari) throw new Error("Missing Dari connection");
  const e2b = await link.server.request("/api/orgs/avyay/credentials", {
    method: "POST",
    body: JSON.stringify({ name: "e2b", kind: "e2b", value: "e2b-own-key" }),
  });
  const draft = {
    id: crypto.randomUUID(),
    tasks: [{ runId: "run-one", taskId: "task-one" }],
    models: [{ catalogId: TERRA, credentialId: dari.id, harnesses: ["codex"] }],
    sandbox: "e2b",
    sandboxCredentialId: ((await e2b.json()) as { id: string }).id,
  };
  const response = await link.server.request(`${link.server.base}/batches`, {
    method: "POST",
    body: JSON.stringify(draft),
  });
  expect(response.status).toBe(202);
  const [input] = link.server.starts;
  if (!input) throw new Error("No run started");
  // Routing keeps Dari's id under the connection's route.
  expect(input).toMatchObject({ model: TERRA, modelName: `dari-link/${TERRA}` });
  const run = initialEvaluation(input, input.modelName);
  expect(run.modelLabel).toBe("GPT-6.1 Terra");
  expect(settingOf(run, "codex")?.label).toBe("GPT-6.1 Terra");
});

test("a run from before runs recorded the name is served by Dari's name; its record and ids stay", async () => {
  const { server } = link;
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
