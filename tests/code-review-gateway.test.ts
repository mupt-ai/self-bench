import { expect, spyOn, test } from "bun:test";
import type { GatewayUsage } from "../src/gateway/platform.js";

const SECRET = "s".repeat(40);
const CREDENTIAL = "8d6b2c4e-1f3a-4b5c-9d7e-0a1b2c3d4e5f";
function completion(model: string): Response {
  const usage = {
    prompt_tokens: 8,
    completion_tokens: 3,
    total_tokens: 11,
    prompt_tokens_details: { cached_tokens: 2, cache_write_tokens: 1 },
    cost: 0.0123,
  };
  const chunks = [
    {
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: `served by ${model}` },
          finish_reason: null,
        },
      ],
    },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { choices: [], usage },
  ].map(
    (chunk) =>
      `data: ${JSON.stringify({ id: "gen-1", object: "chat.completion.chunk", created: 0, model, ...chunk })}\n\n`,
  );
  return new Response(`${chunks.join("")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}
test("review checks spend before each hosted call; gateway attributes usage to the workspace key", async () => {
  const usage: GatewayUsage[] = [];
  const { reviewModel } = await import("../src/code-review/model.js");
  let capReached = false;
  let capChecks = 0;
  let sent:
    | {
        url: string;
        authorized: boolean;
        body: {
          model: string;
          tools?: unknown;
          max_tokens?: number;
          max_completion_tokens?: number;
        };
      }
    | undefined;
  const upstream = spyOn(globalThis, "fetch").mockImplementation((async (req, init) => {
    const request = new Request(req, init);
    const body = (await request.json()) as NonNullable<typeof sent>["body"];
    sent = {
      url: request.url,
      authorized: request.headers.get("authorization") === "Bearer byok-secret",
      body,
    };
    return completion(body.model);
  }) as typeof fetch);
  try {
    const runDeadline = new AbortController();
    const call = await reviewModel(
      {
        secret: SECRET,
        endpoint: () => {
          throw new Error("Endpoint override not allowed");
        },
        credentials: {
          find: async (org, id) =>
            org === 7 && id === CREDENTIAL
              ? { id, kind: "openrouter", auth: "api-key" }
              : undefined,
          secret: async (org, id) =>
            org === 7 && id === CREDENTIAL ? { value: "byok-secret" } : undefined,
        },
        checkSpendCap: async (grant) => {
          capChecks++;
          expect(grant).toMatchObject({
            orgId: 7,
            credentialId: CREDENTIAL,
            tags: { run: "trial-1", trial: "trial-1", role: "reviewer" },
          });
          return capReached ? "Spend cap reached" : undefined;
        },
        recordUsage: (row) => usage.push(row),
        captureError: () => {},
      },
      7,
      { credentialId: CREDENTIAL, model: "openai/gpt-6.2-sol" },
      "trial-1",
      "reviewer",
      runDeadline.signal,
    );
    const answer = await call("proposed diff");
    expect(answer.text).toBe("served by openai/gpt-6.2-sol");
    expect(new URL(sent?.url ?? "https://missing.invalid").hostname).toBe("openrouter.ai");
    expect(sent?.authorized).toBe(true);
    expect(sent?.body.tools).toBeUndefined();
    expect(sent?.body.max_tokens ?? sent?.body.max_completion_tokens).toBe(8192);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      orgId: 7,
      credentialId: CREDENTIAL,
      tags: { role: "reviewer" },
      costUsd: answer.costUsd,
    });
    capReached = true;
    await expect(call("tool transcript would be private")).rejects.toThrow("Spend cap reached");
    expect(capChecks).toBe(2);
    expect(upstream).toHaveBeenCalledTimes(1);
    runDeadline.abort();
  } finally {
    upstream.mockRestore();
  }
});

test("review model requests have an independent 180-second timeout bounded by the run deadline", async () => {
  const { REVIEW_MODEL_CALL_TIMEOUT_MS, reviewModelCallSignal } = await import(
    "../src/code-review/model.js"
  );
  const run = new AbortController();
  const signal = reviewModelCallSignal(run.signal);
  expect(REVIEW_MODEL_CALL_TIMEOUT_MS).toBe(180_000);
  expect(signal).not.toBe(run.signal);
  expect(signal.aborted).toBe(false);
  run.abort();
  expect(signal.aborted).toBe(true);
});

test("foreign, custom, subscription and overridden credentials fail before reading secrets", async () => {
  const { reviewModel } = await import("../src/code-review/model.js");
  for (const credential of [
    undefined,
    { id: CREDENTIAL, kind: "custom", auth: "api-key" },
    { id: CREDENTIAL, kind: "openai", auth: "codex-login" },
    { id: CREDENTIAL, kind: "openrouter", auth: "api-key", endpoint: "https://other.invalid" },
  ] as const) {
    const deps = {
      secret: SECRET,
      endpoint: (url: string) => url,
      credentials: {
        find: async () => credential,
        secret: async () => {
          throw new Error("secret read");
        },
      },
      recordUsage: () => {},
      captureError: () => {},
    };
    await expect(
      reviewModel(
        deps,
        7,
        { credentialId: CREDENTIAL, model: "openai/gpt-6.2-sol" },
        "attempt",
        "novel-judge-1",
      ),
    ).rejects.toThrow("hosted catalog model");
  }
});

test("dataset inference meters the run cap and stops before sending code after a cap or access loss", async () => {
  const { batchModels, generationReviewers } = await import("../src/generation/review/models.js");
  const usage: GatewayUsage[] = [];
  let hasAccess = true;
  const deps = {
    secret: SECRET,
    endpoint: () => {
      throw new Error("Not a custom endpoint");
    },
    credentials: {
      find: async (org: number, id: string) =>
        org === 7 && id === CREDENTIAL
          ? ({ id, kind: "openrouter", auth: "api-key" } as const)
          : undefined,
      secret: async () => ({ value: "fixture-provider-key" }),
    },
    checkSpendCap: async (grant: import("../src/gateway/trial-key.js").TrialKey) => {
      expect(grant.spendCap?.runUsd).toBe(0.01);
      expect(grant.tags.run).toBe("batch");
      return usage.reduce((total, entry) => total + (entry.costUsd ?? 0), 0) >= 0.01
        ? "Spend cap reached"
        : undefined;
    },
    recordUsage: (entry: GatewayUsage) => {
      usage.push(entry);
    },
    captureError: () => {},
  };
  const upstream = spyOn(globalThis, "fetch").mockImplementation((async (req, init) => {
    const request = new Request(req, init);
    expect(new URL(request.url).hostname).toBe("openrouter.ai");
    const body = await request.json();
    expect(body).not.toHaveProperty("tools");
    expect(body.messages[1]).toMatchObject({ role: "user", content: '{"diff":"synthetic PR"}' });
    return completion(body.model);
  }) as typeof fetch);
  try {
    const scope = {
      protocol: "validationbench-v1" as const,
      repository: "fixture/data",
      githubId: 12,
      scanLimit: 1,
      maxCostUsd: 0.01,
      reviewers: [{ credentialId: CREDENTIAL, model: "openai/gpt-6.2-sol" }],
    };
    const key = { orgId: 7, userId: 1, repoId: 2, id: "batch" };
    const [reviewer] = generationReviewers(
      deps,
      key,
      scope,
      7,
      await batchModels(deps, key, scope),
      async () => hasAccess,
      new AbortController().signal,
    );
    if (!reviewer) throw new Error("Missing model");
    expect(await reviewer.complete("review", { diff: "synthetic PR" }, "causality")).toBe(
      "served by openai/gpt-6.2-sol",
    );
    expect(usage).toMatchObject([
      { tags: { run: "batch", trial: "batch/7", role: "review-dataset-causality" } },
    ]);
    expect(usage[0]?.costUsd).toBeGreaterThan(scope.maxCostUsd);
    await expect(reviewer.complete("review", "must not be sent", "discovery")).rejects.toThrow(
      "spend cap",
    );
    hasAccess = false;
    await expect(reviewer.complete("review", "must not be sent", "discovery")).rejects.toThrow(
      "access",
    );
    expect(upstream).toHaveBeenCalledTimes(1);
  } finally {
    upstream.mockRestore();
  }
});

test("a delayed provider body is drained and the spend checkpoint completes before another prompt", async () => {
  const model = "openai/gpt-6.2-sol";
  const { reviewModel } = await import("../src/code-review/model.js");
  const text = await completion(model).text();
  const releaseBody = Promise.withResolvers<void>();
  const bodyStarted = Promise.withResolvers<void>();
  const checkpointStarted = Promise.withResolvers<number>();
  const persist = Promise.withResolvers<void>();
  const upstream = spyOn(globalThis, "fetch").mockImplementation(
    (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            const encode = new TextEncoder();
            const frames = text.split("\n\n");
            controller.enqueue(encode.encode(`${frames.shift()}\n\n`));
            bodyStarted.resolve();
            await releaseBody.promise;
            controller.enqueue(encode.encode(frames.join("\n\n")));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )) as unknown as typeof fetch,
  );
  try {
    const models = await reviewModel(
      {
        secret: SECRET,
        endpoint: () => "",
        credentials: {
          find: async () => ({ id: CREDENTIAL, kind: "openrouter", auth: "api-key" }),
          secret: async () => ({ value: "fake-api-key" }),
        },
        checkSpendCap: async () => undefined,
        recordUsage: () => {},
        captureError: () => {},
      },
      7,
      { credentialId: CREDENTIAL, model },
      "synthetic-run",
      "reviewer",
      undefined,
      {
        begin: async () => {},
        async record(value) {
          checkpointStarted.resolve(value);
          await persist.promise;
        },
      },
    );
    let finished = false;
    const request = models("synthetic prompt").then((answer) => {
      finished = true;
      return answer;
    });
    await bodyStarted.promise;
    expect(finished).toBe(false);
    releaseBody.resolve();
    expect(await checkpointStarted.promise).toBeCloseTo(0.0123);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(finished).toBe(false);
    persist.resolve();
    expect(await request).toMatchObject({ text: `served by ${model}`, costUsd: 0.0123 });
    expect(upstream).toHaveBeenCalledTimes(1);
  } finally {
    releaseBody.resolve();
    persist.resolve();
    upstream.mockRestore();
  }
});
