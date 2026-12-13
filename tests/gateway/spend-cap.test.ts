import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { CredentialInfo } from "../../src/db/credentials.js";
import { measureTrial } from "../../src/evaluation/cost/gateway.js";
import { initialEvaluation } from "../../src/evaluation/store.js";
import { gatewayRoute } from "../../src/gateway/mount.js";
import {
  createSpendCapGuard,
  readOrgSpendCap,
  writeOrgSpendCap,
} from "../../src/gateway/spend-cap.js";
import { readTrialKey, signTrialKey, type TrialKey } from "../../src/gateway/trial-key.js";
import { createGatewayUsageStore } from "../../src/gateway/usage-store.js";
import { evaluationInput } from "../support/evaluation-fixture.js";
import { MemoryRecords } from "../support/evaluation-vault.js";
import { testDatabase } from "../support/test-database.js";

const SECRET = "s".repeat(40);
const CREDENTIAL = "8d6b2c4e-1f3a-4b5c-9d7e-0a1b2c3d4e5f";
const MODEL = "openrouter/acme/model-a";

let database: Awaited<ReturnType<typeof testDatabase>>;
let usageStore: ReturnType<typeof createGatewayUsageStore>;
let records: MemoryRecords;
let upstreamCalls = 0;
let upstream: ReturnType<typeof Bun.serve>;
let api: Server;
let apiUrl: string;

beforeAll(async () => {
  database = await testDatabase();
  usageStore = createGatewayUsageStore(database.db);
  records = new MemoryRecords();
  upstream = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as { model: string };
      upstreamCalls += 1;
      const chunks = [
        {
          choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        {
          choices: [],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.6 },
        },
      ].map(
        (chunk) =>
          `data: ${JSON.stringify({ id: "gen-1", object: "chat.completion.chunk", created: 0, model: body.model, ...chunk })}\n\n`,
      );
      return new Response(`${chunks.join("")}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const credential = {
    id: CREDENTIAL,
    kind: "custom",
    auth: "api-key",
    endpoint: `http://127.0.0.1:${upstream.port}/v1`,
  } as CredentialInfo;
  const route = gatewayRoute({
    secret: SECRET,
    endpoint: (endpoint) => endpoint,
    credentials: {
      find: async (_orgId, id) => (id === CREDENTIAL ? credential : undefined),
      secret: async (_orgId, id) => (id === CREDENTIAL ? { value: "byok-secret" } : undefined),
    },
    modelConfig: (model) =>
      model === MODEL
        ? {
            provider: "openrouter",
            native_model_id: "acme/model-a",
            api: "openai-completions",
            supported_thinking_levels: ["off"],
            default_thinking_level: "off",
            cost: { input: 1, output: 1, cached_input: 0.1, cache_write: 1 },
          }
        : undefined,
    checkSpendCap: (key) =>
      createSpendCapGuard({
        spendTotals: usageStore.spendTotals,
        orgMonthlyCap: (orgId) => readOrgSpendCap(records, orgId),
      }).check(key),
    recordUsage: (entry) => {
      void usageStore.record(entry);
    },
    captureError: () => {},
  });
  api = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://api.test");
    if (!(await route(request, url, response))) response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await upstream.stop(true);
  await new Promise((resolve) => api.close(resolve));
  await database.close();
});

beforeEach(async () => {
  upstreamCalls = 0;
  await writeOrgSpendCap(records, 10, undefined);
  await writeOrgSpendCap(records, 20, undefined);
});

const makeKey = (overrides: Partial<TrialKey> = {}) =>
  signTrialKey(
    {
      orgId: 10,
      credentialId: CREDENTIAL,
      model: MODEL,
      tags: { run: "run-1", trial: "run-1/0" },
      expiresAt: Date.now() + 60_000,
      ...overrides,
    },
    SECRET,
  );

const chat = (key: string, headers: Record<string, string> = {}) =>
  fetch(`${apiUrl}/gateway/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...headers },
    body: JSON.stringify({
      model: `dari/model/${MODEL}`,
      stream: true,
      messages: [{ role: "user", content: "hello" }],
    }),
  });

async function waitForSpend(orgId: number, trial: string, minUsd: number) {
  for (let i = 0; i < 100; i += 1) {
    const cost = await usageStore.trialCost(orgId, trial);
    if (cost && cost.costUsd >= minUsd) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for spend >= ${minUsd}`);
}

test("gateway enforces hard per-trial, per-run, and per-org monthly spend caps with HTTP 402", async () => {
  const trialKey = makeKey({
    tags: { run: "run-trial", trial: "run-trial/0" },
    spendCap: { trialUsd: 0.5 },
  });
  const first = await chat(trialKey);
  expect(first.status).toBe(200);
  await first.text();
  await waitForSpend(10, "run-trial/0", 0.5);
  // A client may repeat the same key, but cannot supply a different key for policy checks.
  const otherKey = makeKey({ orgId: 20 });
  expect((await chat(trialKey, { "x-api-key": otherKey })).status).toBe(401);
  expect((await chat(trialKey, { "x-goog-api-key": otherKey })).status).toBe(401);
  const malformed = await chat(trialKey, { authorization: "Basic invalid", "x-api-key": trialKey });
  expect(malformed.status).toBe(401);
  const blockedTrial = await chat(trialKey, { "x-api-key": trialKey });
  expect(blockedTrial.status).toBe(402);
  expect(await blockedTrial.json()).toMatchObject({
    error: { code: "spend_cap_exceeded", message: expect.stringContaining("trial spent") },
  });
  expect(upstreamCalls).toBe(1);

  const r0 = await chat(
    makeKey({ tags: { run: "run-cap", trial: "run-cap/0" }, spendCap: { runUsd: 0.5 } }),
  );
  expect(r0.status).toBe(200);
  await r0.text();
  await waitForSpend(10, "run-cap/0", 0.5);
  const blockedRun = await chat(
    makeKey({ tags: { run: "run-cap", trial: "run-cap/1" }, spendCap: { runUsd: 0.5 } }),
  );
  expect(blockedRun.status).toBe(402);
  expect(await blockedRun.json()).toMatchObject({
    error: { code: "spend_cap_exceeded", message: expect.stringContaining("run spent") },
  });
  expect(upstreamCalls).toBe(2);

  await writeOrgSpendCap(records, 10, 1.0);
  const blockedOrg = await chat(makeKey({ tags: { run: "run-other", trial: "run-other/0" } }));
  expect(blockedOrg.status).toBe(402);
  expect(await blockedOrg.json()).toMatchObject({
    error: { code: "spend_cap_exceeded", message: expect.stringContaining("monthly limit") },
  });
  expect(upstreamCalls).toBe(2);

  const otherOrg = await chat(
    makeKey({ orgId: 20, tags: { run: "run-org20", trial: "run-org20/0" } }),
  );
  expect(otherOrg.status).toBe(200);
  await otherOrg.text();
  expect(upstreamCalls).toBe(3);
});

test("in-flight spend tracking blocks back-to-back calls before DB commit and never double-counts", async () => {
  let resolveInsert!: () => void;
  const insert = new Promise<void>((resolve) => {
    resolveInsert = resolve;
  });
  const guard = createSpendCapGuard({
    spendTotals: async () => ({ trialUsd: 0, runUsd: 0, orgUsd: 0 }),
  });
  const key = readTrialKey(
    makeKey({ tags: { run: "race", trial: "race/0" }, spendCap: { trialUsd: 0.5 } }),
    SECRET,
  );
  if (!key) throw new Error("Expected valid trial key");
  expect(await guard.check(key)).toBeUndefined();
  const entry = (requestId: string) => ({
    requestId,
    orgId: 10,
    credentialId: CREDENTIAL,
    model: MODEL,
    tags: { run: "race", trial: "race/0" },
    status: "completed" as const,
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.6,
    costSource: "provider" as const,
  });
  guard.track(entry("req-1"), insert);
  expect(await guard.check(key)).toContain("trial spent");
  resolveInsert();
  await insert;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(await guard.check(key)).toBeUndefined();

  // A failed DB insert keeps its spend in memory so later calls are still cut off.
  guard.track(entry("req-failed-write"), Promise.reject(new Error("db write failed")));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(await guard.check(key)).toContain("trial spent");
});

test("gateway is the sole authoritative cost and token ledger for gateway trials", async () => {
  const run = initialEvaluation(
    {
      ...evaluationInput(),
      id: "run-auth",
      modelName: "openai/gpt-6-luna",
      credentials: {
        modelCredentialId: CREDENTIAL,
        sandboxCredentialId: "managed-sandbox",
        provider: "openai",
        auth: "api-key",
      },
    },
    "Luna",
  );
  const trial = run.trials[0];
  if (!trial) throw new Error("Missing trial");
  const fakeStep = {
    source: "agent",
    metrics: { prompt_tokens: 9999, completion_tokens: 9999, cost_usd: 99 },
  };
  const harborFake = {
    records: new Map([["solver/t/agent/trajectory.json", JSON.stringify({ steps: [fakeStep] })]]),
    result: {
      agent_result: {
        n_input_tokens: 9999,
        n_cache_tokens: 0,
        n_output_tokens: 9999,
        cost_usd: 99,
      },
    },
    child: {},
  };
  const measured = await measureTrial(run, trial, 0, harborFake, {
    modelAuth: "api-key",
    gateway: {
      orgId: 10,
      at: {
        api: { url: apiUrl, secret: SECRET },
        usage: {
          trialCost: async () => ({ costUsd: 0, complete: false }),
          trialModels: async () => [
            {
              model: "openai/gpt-6-luna",
              calls: 2,
              input: 120,
              output: 30,
              cacheRead: 50,
              cacheWrite: 10,
            },
          ],
        },
      },
    },
  });
  expect(measured).toEqual({
    modelVerified: true,
    tokenUsage: { input: 120, output: 30, cacheRead: 50, cacheWrite: 10 },
  });
});
