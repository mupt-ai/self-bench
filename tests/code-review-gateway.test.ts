import { expect, test } from "bun:test";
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
test("reviewer uses an isolated non-streaming call, workspace key and gateway metering", async () => {
  const usage: GatewayUsage[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { model: string; tools?: unknown };
      expect(body.tools).toBeUndefined();
      return completion(body.model);
    },
  });
  try {
    const { reviewModel } = await import("../src/code-review/model.js");
    const call = await reviewModel(
      {
        secret: SECRET,
        endpoint: (url) => url,
        credentials: {
          find: async (org) =>
            org === 7
              ? {
                  id: CREDENTIAL,
                  kind: "custom",
                  auth: "api-key",
                  endpoint: `http://127.0.0.1:${upstream.port}/v1`,
                }
              : undefined,
          secret: async () => ({ value: "byok-secret" }),
        },
        recordUsage: (row) => usage.push(row),
        captureError: () => {},
      },
      7,
      { credentialId: CREDENTIAL, model: "local-text" },
      "trial-1",
      "reviewer",
    );
    const answer = await call("proposed diff");
    expect(answer.text).toBe("served by local-text");
    expect(usage).toHaveLength(1);
    expect(usage[0]?.tags.role).toBe("reviewer");
    expect(usage[0]?.costUsd).toBe(answer.costUsd);
  } finally {
    await upstream.stop(true);
  }
});
