import { expect, test } from "bun:test";
import { type CatalogModel, catalog } from "../src/evaluation/catalog.js";
import { trialCost } from "../src/evaluation/cost/trial.js";
import { harnessIds, modelHarnesses, openHarnesses, routeFor } from "../src/evaluation/models.js";
import { initialEvaluation } from "../src/evaluation/store.js";
import { credentialRoute, linkedCatalogModels } from "../src/evaluation/trials/link-routes.js";
import type { DariLinkModels } from "../src/gateway/dari-link/connection.js";
import { evaluationInput } from "./support/evaluation-fixture.js";

test("a Dari connection runs what its grant serves: any harness, or a Claude or Muse plan's own agent alone", () => {
  const sol = catalog.find((model) => model.id === "gpt-6-sol");
  const opus = catalog.find((model) => model.id === "claude-opus-5-5");
  const luna = catalog.find((model) => model.id === "gpt-6-luna");
  const spark = catalog.find((model) => model.id === "muse-spark-1.3");
  const glm = catalog.find((model) => model.id === "glm-5.3");
  if (!sol || !opus || !luna || !spark || !glm) throw new Error("Missing model fixture");
  const linked = (linkModels: DariLinkModels) => ({ kind: "dari-link" as const, linkModels });
  const plans = linked({
    models: [
      { id: "openai/gpt-6-sol" },
      { id: "anthropic/claude-opus-5-5", only: "claude-code" },
      { id: "meta/muse-spark-1.3", only: "muse-code" },
      { id: "opencode-go/glm-5.3", name: "GLM 5.3" },
      { id: "opencode-go/mimo-v9", name: "MiMo V9" },
    ],
    prefixes: [],
  });
  // Dari's id for the model, which the trial's child token names, under the connection.
  expect(credentialRoute(sol, plans)).toMatchObject({
    provider: "dari-link",
    model: "openai/gpt-6-sol",
    harnesses: [...openHarnesses],
  });
  expect(credentialRoute(opus, plans)?.harnesses).toEqual(["claude-code"]);
  expect(credentialRoute(spark, plans)?.harnesses).toEqual(["muse-code"]);
  // A Meta key serves its models to any app, Muse Code included.
  expect(
    credentialRoute(spark, linked({ models: [{ id: "meta/muse-spark-1.3" }], prefixes: [] }))
      ?.harnesses,
  ).toEqual([...openHarnesses, "muse-code"]);
  expect(credentialRoute(luna, plans)).toBeUndefined();
  // A gateway key serves the catalog's models by the gateway's id.
  expect(credentialRoute(luna, linked({ models: [], prefixes: ["openrouter/"] }))?.model).toBe(
    "openrouter/openai/gpt-6-luna",
  );
  // A plan that resells a catalog model under its own name serves that model.
  expect(credentialRoute(glm, plans)).toMatchObject({
    provider: "dari-link",
    model: "opencode-go/glm-5.3",
    harnesses: [...openHarnesses],
  });
  // Served both by its vendor's name and a plan's, it is still the one catalog model.
  const both = linked({
    models: [{ id: "z-ai/glm-5.3" }, { id: "opencode-go/glm-5.3" }],
    prefixes: [],
  });
  expect(credentialRoute(glm, both)?.model).toBe("z-ai/glm-5.3");
  expect(linkedCatalogModels(catalog, [both])).toEqual([]);
  // What the catalog does not list is offered on the connection by Dari's id and name.
  const [mimo, ...others] = linkedCatalogModels(catalog, [plans]);
  expect(others).toEqual([]);
  expect(mimo).toMatchObject({ id: "opencode-go/mimo-v9", label: "MiMo V9" });
  expect(mimo && credentialRoute(mimo, plans)?.harnesses).toEqual([...openHarnesses]);
  expect(mimo && credentialRoute(mimo, linked({ models: [], prefixes: [] }))).toBeUndefined();
});

test("a Dari connection serves a model only gateways list by its vendor's id", () => {
  // A model the curated catalog does not know yet comes in from the gateways' listings alone.
  const listed = (id: string, gateways: Record<string, string>): CatalogModel => ({
    id,
    provider: "openrouter",
    model: gateways.openrouter ?? id,
    label: id,
    harnesses: ["pi"],
    source: "",
    gateways,
  });
  const sol = listed("openai/gpt-6.2-sol", {
    openrouter: "openai/gpt-6.2-sol",
    "vercel-ai-gateway": "openai/gpt-6.2-sol",
  });
  const llama = listed("meta-llama/llama-5", {
    openrouter: "meta-llama/llama-5",
    "vercel-ai-gateway": "meta/llama-5",
  });
  const muse = listed("meta/muse-spark-2", { "vercel-ai-gateway": "meta/muse-spark-2" });
  const plans = {
    kind: "dari-link" as const,
    linkModels: {
      models: [{ id: "openai/gpt-6.2-sol" }, { id: "meta/llama-5" }, { id: "meta/muse-spark-2" }],
      prefixes: [],
    },
  };
  expect(credentialRoute(sol, plans)).toMatchObject({
    provider: "dari-link",
    model: "openai/gpt-6.2-sol",
    harnesses: [...openHarnesses],
  });
  // Dari spells a vendor as one gateway does, not always as the catalog does.
  // and Vercel's `meta/` Llama runs no Muse Code, which speaks only Meta's Muse API.
  expect(credentialRoute(llama, plans)).toMatchObject({
    model: "meta/llama-5",
    harnesses: [...openHarnesses],
  });
  expect(credentialRoute(muse, plans)?.harnesses).toEqual([...openHarnesses, "muse-code"]);
  // Served by the catalog's own row, so not offered again as a model of the connection's own.
  expect(linkedCatalogModels([sol, llama, muse], [plans])).toEqual([]);
  // A gateway key still serves it by the gateway's id.
  const key = { kind: "dari-link" as const, linkModels: { models: [], prefixes: ["openrouter/"] } };
  expect(credentialRoute(sol, key)?.model).toBe("openrouter/openai/gpt-6.2-sol");
  // With a gateway key beside a vendor name, the vendor name wins, so the model is offered once.
  const both = {
    kind: "dari-link" as const,
    linkModels: { models: [{ id: "meta/llama-5" }], prefixes: ["openrouter/"] },
  };
  expect(credentialRoute(llama, both)?.model).toBe("meta/llama-5");
  expect(linkedCatalogModels([llama], [both])).toEqual([]);
});

test("a model offers, before a credential is chosen, every harness some route runs", () => {
  const sol = catalog.find((model) => model.id === "gpt-6-sol");
  const spark = catalog.find((model) => model.id === "muse-spark-1.3");
  if (!sol || !spark) throw new Error("Missing model fixture");
  // Gateways carry an OpenAI model to Claude Code; only Meta's API runs Muse Code.
  expect(modelHarnesses(sol)).toEqual([...openHarnesses]);
  expect(modelHarnesses(spark)).toEqual([...harnessIds]);
  // Muse Code stays a Meta key's default.
  expect(routeFor(spark, "meta")?.harnesses[0]).toBe("muse-code");
});

test("a Meta trial on another vendor's harness is priced at reference rates", () => {
  const pricing = {
    input: 2,
    output: 8,
    cacheRead: 0.5,
    cacheWrite: 2.5,
    source: "https://provider.example/pricing",
    asOf: "2026-10-13",
  };
  const trajectory = {
    agent: { model_name: "muse-spark-1.3" },
    steps: [{ source: "agent", metrics: { prompt_tokens: 1000, completion_tokens: 100 } }],
  };
  const files = new Map([["agent/trajectory.json", JSON.stringify(trajectory)]]);
  const result = {
    agent_result: { n_input_tokens: 1000, n_cache_tokens: 0, n_output_tokens: 100 },
  };
  const run = initialEvaluation(
    {
      ...evaluationInput(),
      modelName: "meta/muse-spark-1.3",
      pricing,
      credentials: {
        modelCredentialId: "key",
        sandboxCredentialId: "sandbox",
        provider: "meta",
        auth: "api-key",
      },
    },
    "Test",
  );
  // Harbor's figure for a Muse model under Codex comes from another vendor's table.
  const meta = { agent_result: { ...result.agent_result, cost_usd: 99 } };
  expect(trialCost(run, "codex", files, meta)).toMatchObject({
    modelVerified: true,
    apiCostUsd: 0.0028,
    costSource: "reference-rates",
  });
});
