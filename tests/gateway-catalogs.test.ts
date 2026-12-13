import { afterEach, expect, test } from "bun:test";
import { findModel, nativePricing } from "../src/contracts/models.js";
import { gatewayModelPrice, refreshGateway, servedModelCost } from "../src/gateway/live-catalog.js";
import {
  type GatewayId,
  gatewayIds,
  gatewayModelId,
  gatewayPricing,
  setGatewayListing,
} from "../src/gateway/registry.js";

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
