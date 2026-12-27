import { expect, spyOn, test } from "bun:test";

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
