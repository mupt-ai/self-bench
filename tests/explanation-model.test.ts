import { expect, test } from "bun:test";
import type { CredentialInfo } from "../src/db/credentials.js";
import {
  explanationModel,
  explanationSelectionSchema,
  headerSecrets,
} from "../src/evaluation/summaries/explanation-model.js";
import { refreshGateway } from "../src/model-gateways/catalog.js";
import { setGatewayListing } from "../src/model-gateways/index.js";

const key = (
  kind: CredentialInfo["kind"],
  extra: Partial<CredentialInfo> = {},
): CredentialInfo => ({
  id: crypto.randomUUID(),
  name: "My Key",
  kind,
  auth: "api-key",
  createdAt: "",
  ...extra,
});

test("explanations route chosen catalog models independently of the original solver", () => {
  for (const kind of ["openai", "openrouter", "vercel-ai-gateway"] as const) {
    const model = explanationModel(key(kind), "gpt-6-sol", {});
    expect(model.provider).toBe(kind);
    expect(model.model).toBe(kind === "openai" ? "gpt-6-sol" : "openai/gpt-6-sol");
    expect(model.summaryModel).toBe("gpt-6-sol");
  }
  expect(explanationModel(key("anthropic"), "claude-opus-5-5", {}).provider).toBe("anthropic");
  expect(() => explanationModel(key("anthropic"), "gpt-6-sol", {})).toThrow("selected API key");
  expect(() => explanationModel(key("e2b"), "gpt-6-sol", {})).toThrow("selected API key");
  expect(() => explanationModel(key("openai", { auth: "codex-login" }), "gpt-6-sol", {})).toThrow(
    "sign-in",
  );
});

test("custom explanation endpoints are saved, approved and use an environment key reference", () => {
  const credential = key("custom", { endpoint: "https://model.example/v1" });
  expect(() => explanationModel(credential, "my-model", {})).toThrow("operator-approved");
  const model = explanationModel(credential, "my-model", {
    SELFBENCH_CUSTOM_MODEL_HOSTS: "model.example",
  });
  expect(JSON.parse(model.models).providers.custom).toMatchObject({
    api: "openai-completions",
    baseUrl: "https://model.example/v1",
    apiKey: "$OPENAI_API_KEY",
  });
  expect(model.thinking).toBe("default");
  // A LiteLLM proxy on its own port, with headers: Pi reads each from a variable, since a value
  // written into models.json would run as a command (`!…`) or expand the worker's variables.
  const proxy = explanationModel(
    key("custom", { endpoint: "https://litellm.corp:4000/v1" }),
    "bedrock-claude",
    { SELFBENCH_CUSTOM_MODEL_HOSTS: "litellm.corp:4000" },
    { "x-litellm-tags": "!touch /tmp/pwned", "x-team": "$DATABASE_URL" },
  );
  expect(JSON.parse(proxy.models).providers.custom.headers).toEqual({
    "x-litellm-tags": "$SELFBENCH_HEADER_0",
    "x-team": "$SELFBENCH_HEADER_1",
  });
  expect(proxy.models).not.toContain("pwned");
  expect(proxy.env).toEqual({
    SELFBENCH_HEADER_0: "!touch /tmp/pwned",
    SELFBENCH_HEADER_1: "$DATABASE_URL",
  });
  // Only a credential-length value is redacted: a short tag stays readable in the answer.
  expect(headerSecrets({ env: { A: "team-a", B: "gw_0123456789abcdef" } })).toEqual([
    "gw_0123456789abcdef",
  ]);
  expect(
    explanationSelectionSchema.safeParse({ credentialId: credential.id, model: "!shell-command" })
      .success,
  ).toBe(false);
  expect(
    explanationSelectionSchema.safeParse({
      credentialId: credential.id,
      model: "my-model",
      endpoint: "http://localhost",
    }).success,
  ).toBe(false);
});

test("Vercel explanations preserve registry model compatibility", async () => {
  const gateway = "vercel-ai-gateway";
  try {
    await refreshGateway(gateway, (async () =>
      Response.json({
        data: [
          {
            id: "openai/gpt-6-sol",
            name: "GPT-6 Sol",
            type: "language",
            supported_parameters: ["tools"],
            modalities: { input: ["text"], output: ["text"] },
            context_window: 200000,
            max_tokens: 32000,
            pricing: { input: "0.000002", output: "0.00001" },
            reasoning_options: [{ type: "effort", values: ["low", "high"] }],
          },
        ],
      })) as never);
    const model = explanationModel(key(gateway), "gpt-6-sol", {});
    const definition = JSON.parse(model.models).providers[gateway].models[0];
    expect(definition.contextWindow).toBe(200000);
    expect(definition.compat).toMatchObject({
      allowEmptySignature: true,
      forceAdaptiveThinking: true,
    });
    expect(definition.thinkingLevelMap).toEqual({ low: "low", high: "high" });
  } finally {
    setGatewayListing(gateway, { models: [], rates: new Map() });
  }
});
