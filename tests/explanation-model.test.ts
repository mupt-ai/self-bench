import { expect, test } from "bun:test";
import type { CredentialInfo } from "../src/db/credentials.js";
import {
  explanationModel,
  explanationSelectionSchema,
  headerSecrets,
} from "../src/evaluation/summaries/explanation-model.js";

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
    expect(explanationModel(key(kind), "gpt-6-sol", {})).toEqual({
      model: kind === "openai" ? "openai/gpt-6-sol" : `${kind}/openai/gpt-6-sol`,
      thinking: "high",
    });
  }
  expect(explanationModel(key("anthropic"), "claude-opus-5-5", {}).model).toBe(
    "anthropic/claude-opus-5-5",
  );
  expect(() => explanationModel(key("anthropic"), "gpt-6-sol", {})).toThrow("selected API key");
  expect(() => explanationModel(key("e2b"), "gpt-6-sol", {})).toThrow("selected API key");
  expect(() => explanationModel(key("openai", { auth: "codex-login" }), "gpt-6-sol", {})).toThrow(
    "sign-in",
  );
});

test("custom explanation endpoints must be approved by the operator", () => {
  const credential = key("custom", { endpoint: "https://model.example/v1" });
  expect(() => explanationModel(credential, "my-model", {})).toThrow("operator-approved");
  expect(
    explanationModel(credential, "my-model", { SELFBENCH_CUSTOM_MODEL_HOSTS: "model.example" }),
  ).toEqual({ model: "custom/my-model", thinking: "default", maxTokens: 16_384 });
  // Only a credential-length value is redacted: a short tag stays readable in the answer.
  expect(headerSecrets({ a: "team-a", b: "gw_0123456789abcdef" })).toEqual(["gw_0123456789abcdef"]);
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
