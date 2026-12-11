import { afterEach, expect, test } from "bun:test";
import { evaluationCatalog } from "../src/evaluation/catalog.js";
import { modelRoutes, openHarnesses, routeFor } from "../src/evaluation/models.js";
import { bedrockVendor, setBedrockModels } from "../src/model-gateways/bedrock.js";
import { vendorName } from "../src/public/vendors.js";

// Amazon Bedrock as the Run page offers it: a route for each model Bedrock lists.

afterEach(() => setBedrockModels(new Map()));

test("Bedrock serves a model it lists, on its global inference profile, at its list price", () => {
  setBedrockModels(
    new Map([
      ["global.anthropic.claude-opus-5-5", { rates: [4, 20, 0.4, 5], asOf: "2026-12-01" }],
      ["anthropic.claude-opus-5-5", undefined],
      ["openai.gpt-6-sol", undefined],
    ]),
  );
  const models = evaluationCatalog();
  const opus = models.find((model) => model.id === "claude-opus-5-5");
  const sol = models.find((model) => model.id === "gpt-6-sol");
  if (!opus || !sol) throw new Error("Missing models");
  expect(opus.bedrock).toBe("global.anthropic.claude-opus-5-5");
  // No global profile: the model's own id in the region.
  expect(sol.bedrock).toBe("openai.gpt-6-sol");
  expect(models.find((model) => model.id === "claude-haiku-5-5")?.bedrock).toBeUndefined();
  const route = routeFor(opus, "amazon-bedrock");
  // The gateway speaks Bedrock to every harness, at the model's own levels.
  expect(route).toMatchObject({
    model: "global.anthropic.claude-opus-5-5",
    harnesses: openHarnesses,
    thinking: opus.thinking,
    pricing: { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
  });
  expect(modelRoutes(opus).at(-1)?.provider).toBe("amazon-bedrock");
  // A Bedrock run's vendor is the model's maker, after any region.
  expect(bedrockVendor("amazon-bedrock/global.zai.glm-5.3")).toBe("z-ai");
  expect(
    vendorName({ provider: "amazon-bedrock", model: { name: "eu.anthropic.claude-sonnet-5" } }),
  ).toBe(vendorName({ provider: "anthropic", model: { name: "claude-sonnet-5" } }));
});
