import { afterEach, expect, test } from "bun:test";
import { completeModel } from "../../src/gateway/complete.js";
import { modelReplies } from "../support/model-replies.js";

const CREDENTIAL = "8d6b2c4e-1f3a-4b5c-9d7e-0a1b2c3d4e5f";
let models: ReturnType<typeof modelReplies> | undefined;
afterEach(() => models?.restore());

const ask = () =>
  completeModel(
    {
      secret: "s".repeat(40),
      endpoint: (endpoint) => endpoint,
      credentials: {
        find: async () => ({ id: CREDENTIAL, kind: "openrouter", auth: "api-key" }),
        secret: async () => ({ value: "byok-secret" }),
      },
      recordUsage: () => {},
      captureError: () => {},
    },
    {
      orgId: 7,
      credentialId: CREDENTIAL,
      model: "openrouter/openai/gpt-6-sol",
      tags: {},
      expiresAt: Date.now() + 60_000,
    },
    { prompt: "Hello", retries: 0, signal: AbortSignal.timeout(10_000) },
  );

test.each([
  [401, { message: "Invalid key" }, true],
  [402, { message: "Insufficient credits" }, true],
  [403, { message: "No access to this model" }, true],
  [429, { message: "You exceeded your quota", code: "insufficient_quota" }, true],
  [429, { message: "Slow down", code: "rate_limit_exceeded" }, false],
  [400, { message: "At most 401 messages" }, false],
  [500, { message: "Internal error" }, false],
])("a provider's %i %o refuses the key: %p", async (status, error, refused) => {
  models = modelReplies(() => Response.json({ error }, { status }));
  const failure = await ask().catch((thrown: unknown) => thrown);
  expect(failure).toMatchObject({ name: refused ? "ModelKeyRejectedError" : "Error" });
  expect((failure as Error).message).toContain(error.message);
  // Not sent again: a failed call may be paid for.
  expect(models.requests).toHaveLength(1);
});
