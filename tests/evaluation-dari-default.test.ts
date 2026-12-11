import { expect, test } from "bun:test";
import { dariEndpoint } from "../src/db/credential-endpoints.js";
import { credentialSchema } from "../src/db/credentials.js";
import { dariRouter, evaluationCatalog } from "../src/evaluation/catalog.js";
import { isDariRun } from "../src/evaluation/cost/dari/cost.js";
import { routeFor } from "../src/evaluation/models.js";
import { initialEvaluation } from "../src/evaluation/store.js";
import {
  customEndpointApi,
  endpointPicksEffort,
  gatewayTrial,
  trialRoute,
} from "../src/evaluation/trials/gateway.js";
import type { EvaluationInput } from "../src/evaluation/types.js";

test("a cleared endpoint field saves no endpoint, so a Dari credential runs the default router", () => {
  expect(
    credentialSchema.parse({ name: "Dari", kind: "dari", value: "test-key", endpoint: "" })
      .endpoint,
  ).toBeUndefined();
});

test("Dari Router is built in and needs only a Dari API key", () => {
  expect(evaluationCatalog().find((model) => model.id === "dari/routing")).toEqual(dariRouter);
  expect(
    credentialSchema.parse({ name: "Dari", kind: "dari", value: "test-key" }).endpoint,
  ).toBeUndefined();
  expect(routeFor(dariRouter, "dari")?.harnesses).toEqual(["pi", "codex", "claude-code"]);
  expect(routeFor(dariRouter, "openai")).toBeUndefined();
  expect(routeFor(dariRouter, "openrouter")).toBeUndefined();
});

test("a Dari credential runs the default router or the one it names", () => {
  expect(dariEndpoint()).toBe("https://routing.dari.dev/v1");
  expect(dariEndpoint("https://routing.dari.dev/v1")).toBe("https://routing.dari.dev/v1");
  expect(dariEndpoint("https://routing.dari.dev/rtr_211f770c8cbf46cab1b325ec00475895")).toBe(
    "https://routing.dari.dev/rtr_211f770c8cbf46cab1b325ec00475895",
  );
  // A request address keeps only its router: the harness appends the API method.
  expect(
    dariEndpoint("https://routing.dari.dev/rtr_211f770c8cbf46cab1b325ec00475895/chat/completions"),
  ).toBe("https://routing.dari.dev/rtr_211f770c8cbf46cab1b325ec00475895");
  for (const refused of ["https://example.test/v1", "https://routing.dari.dev/a/b"])
    expect(() => dariEndpoint(refused)).toThrow();
  const router = credentialSchema.parse({
    name: "Dari",
    kind: "dari",
    value: "test-key",
    endpoint: "https://routing.dari.dev/rtr_abc123",
  });
  expect(router.endpoint).toBe("https://routing.dari.dev/rtr_abc123");
  expect(() =>
    credentialSchema.parse({
      name: "Dari",
      kind: "dari",
      value: "test-key",
      endpoint: "https://example.test/v1",
    }),
  ).toThrow();
  expect(() =>
    credentialSchema.parse({
      name: "OpenAI",
      kind: "openai",
      value: "test-key",
      endpoint: "https://routing.dari.dev/v1",
    }),
  ).toThrow();
});

test("the built-in Dari route uses the existing response-price adapter", () => {
  const input: EvaluationInput = {
    id: "test",
    repoId: 1,
    tenant: "test",
    startedBy: "test",
    createdAt: "2026-10-20T00:00:00Z",
    harnesses: ["pi"],
    sandbox: "modal",
    model: dariRouter.id,
    modelName: `${dariRouter.provider}/${dariRouter.model}`,
    tasks: [],
    credentials: {
      provider: "dari" as const,
      modelCredentialId: "key",
      sandboxCredentialId: "sandbox",
    },
  };
  const trial = gatewayTrial(input, "pi", input.modelName, {
    OPENAI_API_KEY: "test-key",
    OPENAI_BASE_URL: "https://routing.dari.dev/v1",
  });
  expect(input.modelName).toBe("dari/routing");
  const run = initialEvaluation(input, input.modelName);
  expect(run.modelLabel).toBe("Dari Router");
  expect(trial.model).toBe("openai/dari/routing");
  expect(trial.extraAllowedHosts).toEqual(["routing.dari.dev"]);
  expect(trial.agent).toBe("harbor_agents:DariPi");
  expect(trial.agentArguments).toEqual(["--agent-kwarg", "model_api=openai-completions"]);
  expect(isDariRun(run)).toBe(true);
});

test("a Dari credential stays direct on Pi and goes through the gateway on Codex and Claude Code", () => {
  const input = {
    modelName: "dari/routing",
    credentials: { provider: "dari", auth: "api-key" },
  } as EvaluationInput;
  expect(trialRoute(input, "pi")).toBe("direct");
  expect(trialRoute(input, "codex")).toBe("gateway");
  expect(trialRoute(input, "claude-code")).toBe("gateway");
});

test("a router picks its own effort, and a custom endpoint is called in its harness's protocol", () => {
  const dari = { credentials: { provider: "dari", auth: "api-key" } } as EvaluationInput;
  const custom = { credentials: { provider: "custom", auth: "api-key" } } as EvaluationInput;
  const openai = { credentials: { provider: "openai", auth: "api-key" } } as EvaluationInput;
  expect(["pi", "codex", "claude-code"].map((h) => endpointPicksEffort(dari, h as never))).toEqual([
    true,
    true,
    true,
  ]);
  expect(endpointPicksEffort(custom, "codex")).toBe(true);
  expect(endpointPicksEffort(custom, "claude-code")).toBe(false);
  expect(endpointPicksEffort(openai, "codex")).toBe(false);
  expect(customEndpointApi(custom, "codex")).toEqual({ api: "openai-responses" });
  expect(customEndpointApi(custom, "claude-code")).toEqual({ api: "anthropic-messages" });
  expect(customEndpointApi(custom, "pi")).toEqual({});
  expect(customEndpointApi(openai, "codex")).toEqual({});
});

test("a custom model offers Claude Code on its endpoint but not on an OpenAI key", () => {
  const custom = { ...dariRouter, id: "custom", provider: "custom" as const, harnesses: [] };
  expect(routeFor(custom, "custom")?.harnesses).toContain("claude-code");
  expect(routeFor(custom, "openai")?.harnesses).not.toContain("claude-code");
});
