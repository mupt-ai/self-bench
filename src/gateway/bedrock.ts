import { type ModelPricing, ratesPricing } from "../contracts/models.js";
import type { ListedRates } from "./registry.js";

/**
 * Amazon Bedrock: a provider of several vendors' models that a trial reaches through SelfBench's
 * gateway, signed with the org's own AWS credential (a Bedrock API key, an access key pair, or a
 * role SelfBench assumes). `amazon-bedrock` is both its credential kind and the gateway's provider
 * id. Server processes load its models and list prices from @mupt-ai/dari-gateway's catalog
 * (live-catalog.ts); the browser reads a model's Bedrock id from the API (CatalogModel.bedrock).
 */
export const BEDROCK = "amazon-bedrock";

const PRICING_PAGE = "https://aws.amazon.com/bedrock/pricing/";

/** Bedrock's models by its own id, with their list prices where the catalog has them. */
let listed: ReadonlyMap<string, ListedRates | undefined> = new Map();

export function setBedrockModels(models: ReadonlyMap<string, ListedRates | undefined>): void {
  listed = models;
}

/** Vendors Bedrock spells differently from the catalog, which spells them as OpenRouter does. */
const VENDORS: Readonly<Record<string, string>> = { "z-ai": "zai", "meta-llama": "meta" };
/** The geography a cross-region inference profile's id leads with (`us.`, `global.`). */
const PROFILE = /^(global|us|us-gov|eu|apac|au|jp|in|ca)\./;

/**
 * Bedrock's id for the catalog model `vendor/model` (`anthropic/claude-opus-5-5`): its global
 * cross-region inference profile, which any commercial region serves, else the model's own id.
 * Undefined when Bedrock lists neither.
 */
export function bedrockModelId(id: string): string | undefined {
  const slash = id.indexOf("/");
  if (slash <= 0) return undefined;
  const vendor = id.slice(0, slash);
  const name = `${VENDORS[vendor] ?? vendor}.${id.slice(slash + 1)}`;
  return [`global.${name}`, name].find((candidate) => listed.has(candidate));
}

/** The catalog vendor of a Bedrock model id: `global.anthropic.claude-opus-5-5` is anthropic. */
export function bedrockVendor(id: string): string {
  const [vendor = ""] = id
    .replace(/^amazon-bedrock\//, "")
    .replace(PROFILE, "")
    .split(".");
  return Object.entries(VENDORS).find(([, spelled]) => spelled === vendor)?.[0] ?? vendor;
}

/** Bedrock's list price for its model `id`, when the catalog has one. */
export function bedrockPricing(id: string): ModelPricing | undefined {
  const rates = listed.get(id);
  return rates && ratesPricing(rates.rates, PRICING_PAGE, rates.asOf, rates);
}
