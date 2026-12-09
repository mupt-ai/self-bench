import { afterEach, expect, test } from "bun:test";
import { findModel, nativePricing } from "../src/contracts/models.js";
import {
  gatewayModelPrice,
  refreshGateway,
  servedModelCost,
} from "../src/model-gateways/catalog.js";
import {
  catalogModelId,
  type GatewayId,
  gatewayIds,
  gatewayModelId,
  gatewayPricing,
  gatewayServes,
  listedModels,
  setGatewayListing,
} from "../src/model-gateways/index.js";

afterEach(() => {
  for (const gateway of gatewayIds) setGatewayListing(gateway, { models: [], rates: new Map() });
});

/** An OpenRouter model a harness can drive, at `pricing`. */
const routed = (id: string, pricing: object) => ({
  id,
  pricing,
  architecture: { input_modalities: ["text"], output_modalities: ["text"] },
  supported_parameters: ["tools"],
});

const respond = (data: unknown[], status = 200) =>
  (async () => Response.json({ data }, { status })) as unknown as typeof fetch;

function sol() {
  const model = findModel("gpt-6-sol");
  if (!model) throw new Error("Missing Sol");
  return model;
}

/** Sol's price through `gateway`, as generation and evaluation read it. */
const solPricing = (gateway: GatewayId) =>
  gatewayPricing(gateway, gatewayModelId(gateway, sol().openRouter), sol().rates?.gateway);

test("OpenRouter pricing comes from the models API, native pricing stays in the catalog", async () => {
  await refreshGateway(
    "openrouter",
    respond([
      routed("openai/gpt-6-sol", {
        prompt: "0.000003",
        completion: "0.000015",
        input_cache_read: "0.0000003",
        input_cache_write: "0.00000375",
        overrides: [
          { utc_days: ["saturday"], prompt: "0.0000015", completion: "0.0000075" },
          { min_prompt_tokens: 300_000, prompt: "0.000008", completion: "0.00003" },
          { min_prompt_tokens: 272_000, prompt: "0.000006", completion: "0.00002" },
        ],
      }),
      routed("moonshotai/kimi-k3", { prompt: "0.000003", completion: "0.000015" }),
      { id: "not/in-catalog", pricing: { prompt: "1", completion: "1" } },
    ]),
  );
  expect(solPricing("openrouter")).toMatchObject({
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    source: "https://openrouter.ai/openai/gpt-6-sol",
    asOf: new Date().toISOString().slice(0, 10),
    // An override reprices prompts over its threshold; this one leaves out the cache prices the
    // listed rates have, so nothing prices prompts past 272,000.
    maxInputTokens: 272_000,
  });
  expect(solPricing("openrouter")?.longContext).toBeUndefined();
  expect(nativePricing(sol())).toMatchObject({
    input: 2,
    output: 10,
    longContext: [{ from: 272_001, input: 4, output: 15, cacheRead: 0.4, cacheWrite: 5 }],
  });
  expect(nativePricing(sol())?.maxInputTokens).toBeUndefined();
  const kimi = gatewayPricing("openrouter", "moonshotai/kimi-k3");
  expect(kimi).toMatchObject({ cacheRead: 3, cacheWrite: 3 });
  // One rate covers its whole context window, so no prompt is too long to price.
  expect(kimi?.maxInputTokens).toBeUndefined();
  // Each gateway keeps its own prices: Vercel's are still the catalog's reference rates.
  expect(solPricing("vercel-ai-gateway")).toMatchObject({ input: 2, asOf: "2026-09-23" });
});

test("models a gateway does not price keep the catalog's reference rates", async () => {
  await refreshGateway(
    "openrouter",
    respond([
      { id: "openai/gpt-6-sol", pricing: { prompt: "-1", completion: "0.00001" } },
      routed("openai/gpt-6-luna", { prompt: "0.0000001", completion: "0.0000005" }),
    ]),
  );
  expect(solPricing("openrouter")).toMatchObject({ input: 2, asOf: "2026-09-23" });
});

test("Jev's variable price does not hide its agent-capable OpenRouter route", async () => {
  await refreshGateway(
    "openrouter",
    respond([
      routed("openai/gpt-6-luna", { prompt: "0.0000001", completion: "0.0000005" }),
      {
        ...routed("typesafe/jev-router", { prompt: "-1", completion: "-1" }),
        name: "TypeSafe: Jev Router",
      },
      // Models with missing or invalid prices stay listed, unpriced.
      routed("vendor/missing-price", {}),
      routed("vendor/partial-price", { prompt: "-1", completion: "0.000002" }),
      routed("vendor/invalid-price", { prompt: "garbage", completion: "garbage" }),
    ]),
  );
  expect(listedModels("openrouter")).toContainEqual({
    id: "typesafe/jev-router",
    label: "Jev Router",
  });
  expect(listedModels("openrouter")).toHaveLength(5);
  expect(gatewayPricing("openrouter", "vendor/partial-price")).toBeUndefined();
  expect(gatewayServes("openrouter", "typesafe/jev-router")).toBe(true);
  expect(gatewayPricing("openrouter", "typesafe/jev-router")).toBeUndefined();
  expect(gatewayServes("openrouter", "vendor/not-listed")).toBe(false);
});

test("a failed or empty refresh keeps the last good rates", async () => {
  await expect(refreshGateway("openrouter", respond([], 503))).rejects.toThrow(/503/);
  await expect(refreshGateway("vercel-ai-gateway", respond([]))).rejects.toThrow(
    /Vercel AI Gateway returned no prices/,
  );
  expect(solPricing("openrouter")).toMatchObject({ input: 2, output: 10 });
});

test("OpenRouter's agent-capable models come from the gateway's catalog, in its order", async () => {
  let url = "";
  const agent = (id: string, extra: object = {}) => ({
    id,
    name: `Vendor: Name of ${id}`,
    pricing: { prompt: "0.000001", completion: "0.000002" },
    architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
    supported_parameters: ["tools", "reasoning"],
    ...extra,
  });
  await refreshGateway("openrouter", (async (input: string) => {
    url = input;
    return Response.json({
      data: [
        agent("z-ai/glm-5.3-flash", { reasoning: { supported_efforts: ["max", "none", "low"] } }),
        agent("vendor/no-tools", { supported_parameters: ["reasoning"] }),
        agent("vendor/images", { architecture: { output_modalities: ["image"] } }),
        agent("vendor/model:free"),
        agent("openrouter/auto"),
        agent("moonshotai/kimi-k3", { name: "", supported_parameters: ["tools"] }),
      ],
    });
  }) as unknown as typeof fetch);
  expect(url).toBe("https://openrouter.ai/api/v1/models");
  expect(listedModels("openrouter")).toEqual([
    {
      id: "z-ai/glm-5.3-flash",
      label: "Name of z-ai/glm-5.3-flash",
      thinking: ["off", "low", "max"],
    },
    { id: "moonshotai/kimi-k3", label: "moonshotai/kimi-k3" },
  ]);
  // Variants and OpenRouter's own routers stay out of the picker but keep their prices.
  expect(gatewayServes("openrouter", "vendor/model:free")).toBe(true);
  await expect(refreshGateway("openrouter", respond([], 503))).rejects.toThrow(/503/);
  expect(listedModels("openrouter")).toHaveLength(2);
});

test("Vercel AI Gateway's language models come from the catalog, at its prices", async () => {
  const language = (id: string, extra: object = {}) => ({
    id,
    name: `Name of ${id}`,
    type: "language",
    supported_parameters: ["tools"],
    modalities: { input: ["text", "image"], output: ["text"] },
    pricing: { input: "0.0000014", output: "0.0000044", input_cache_read: "0.00000014" },
    ...extra,
  });
  await refreshGateway(
    "vercel-ai-gateway",
    respond([
      language("zai/glm-5.3", {
        reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
      }),
      language("vendor/embedding", { type: "embedding" }),
      language("vendor/tiered", {
        pricing: {
          input: "0.000001",
          output: "0.000002",
          input_tiers: [
            { cost: "0.000001", min: 0, max: 128001 },
            { cost: "0.000002", min: 128001 },
          ],
        },
      }),
    ]),
  );
  expect(listedModels("vercel-ai-gateway").map(({ pi: _pi, ...model }) => model)).toEqual([
    { id: "zai/glm-5.3", label: "Name of zai/glm-5.3", thinking: ["low", "high", "max"] },
    { id: "vendor/tiered", label: "Name of vendor/tiered" },
  ]);
  // Its unlisted cache prices follow the input price in its long-context tier too.
  expect(gatewayPricing("vercel-ai-gateway", "vendor/tiered")).toMatchObject({
    input: 1,
    longContext: [{ from: 128_001, input: 2, output: 2, cacheRead: 2, cacheWrite: 2 }],
  });
  // Cache writes fall back to the input price; the curated GLM takes Vercel's spelling and price.
  const glm = findModel("glm-5.3");
  if (!glm) throw new Error("Missing GLM");
  expect(
    gatewayPricing("vercel-ai-gateway", gatewayModelId("vercel-ai-gateway", glm.openRouter)),
  ).toMatchObject({
    input: 1.4,
    output: 4.4,
    cacheRead: 0.14,
    cacheWrite: 1.4,
    source: "https://vercel.com/ai-gateway/models/glm-5.3",
  });
});

test("gateways spell some vendors their own way; the catalog spells them as OpenRouter does", () => {
  expect(gatewayModelId("vercel-ai-gateway", "z-ai/glm-5.3")).toBe("zai/glm-5.3");
  expect(catalogModelId("vercel-ai-gateway", "zai/glm-5.3")).toBe("z-ai/glm-5.3");
  expect(catalogModelId("vercel-ai-gateway", "spacexai/grok-4.7")).toBe("x-ai/grok-4.7");
  expect(catalogModelId("vercel-ai-gateway", "anthropic/claude-sonnet-5")).toBe(
    "anthropic/claude-sonnet-5",
  );
});

test("a router's call is priced at the list rates of the model its response named", () => {
  // Within every model's base rates (below Astra's 272k long-context tier).
  const usage = { input: 100_000, output: 10_000, cacheRead: 100_000, cacheWrite: 0 };
  // Shift names its models bare; the vendor that lists one prices it.
  for (const [named, id] of [
    ["gpt-6-astra", "openai/gpt-6-astra"],
    ["claude-sonnet-5-5", "anthropic/claude-sonnet-5-5"],
    ["openai/gpt-6-luna", "openai/gpt-6-luna"],
  ] as const) {
    const price = gatewayModelPrice(id);
    if (!price) throw new Error(`The catalog does not price ${id}`);
    expect(servedModelCost(named, usage)).toBeCloseTo(
      (price.input + price.output / 10 + (price.cached_input ?? price.input)) / 10,
    );
  }
  expect(servedModelCost("shift-1", usage)).toBeUndefined();
});
