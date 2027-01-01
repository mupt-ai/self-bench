import { BEDROCK, bedrockVendor, catalogModelId, isGateway } from "@mupt-ai/dari-gateway/models";

/**
 * Model vendors: one color and one display name each, for every place that shows a model, the
 * public site, the app's results chart, and the link preview images the server draws.
 */

/** What a model's vendor is read from: a public setting, or a run in the app. */
export type ModelSource = { provider: string; model: { name: string } };

/** The model's vendor, which colors its point: gateway models by the vendor they route to. */
function vendor(setting: ModelSource): string {
  // A Dari connection's model is named for its vendor (settingOf), or by Dari's id, which leads
  // with the provider: a gateway's model is read as that gateway's.
  if (setting.provider === "dari-link") {
    const [first = "", ...rest] = setting.model.name.replace(/^dari-link\//, "").split("/");
    return isGateway(first)
      ? vendor({ provider: first, model: { name: rest.join("/") } })
      : first || setting.provider;
  }
  // Bedrock names a model by its vendor after any region: `global.anthropic.claude-opus-5-5`.
  if (setting.provider === BEDROCK) return bedrockVendor(setting.model.name) || BEDROCK;
  if (!isGateway(setting.provider)) return setting.provider;
  // Catalog names put the vendor first ("z-ai/glm-5.3"); run names prefix the gateway, which may
  // spell the vendor its own way ("vercel-ai-gateway/zai/glm-5.3").
  const [first = "", ...rest] = setting.model.name.split("/");
  const gateway = isGateway(first) ? first : setting.provider;
  const name = isGateway(first) ? rest.join("/") : setting.model.name;
  return catalogModelId(gateway, name).split("/")[0] || gateway;
}

export const CUSTOM_VENDOR = "Custom";

const vendors: Record<string, { name: string; color: string }> = {
  openai: { name: "OpenAI", color: "#0f9f7a" },
  anthropic: { name: "Anthropic", color: "#d4714e" },
  google: { name: "Google", color: "#3b7ddd" },
  "z-ai": { name: "Z.ai", color: "#8b5cf6" },
  deepseek: { name: "DeepSeek", color: "#4f63d8" },
  moonshotai: { name: "Moonshot AI", color: "#c0457a" },
  meta: { name: "Meta", color: "#0ea5e9" },
  typesafe: { name: "TypeSafe", color: "#b08a20" },
  dari: { name: "Dari", color: "#b84bd1" },
  custom: { name: CUSTOM_VENDOR, color: "#8a8580" },
};

export function vendorColor(setting: ModelSource): string {
  return vendors[vendor(setting)]?.color ?? "#8a8580";
}

/** The name of the model's vendor, for grouping points by who made the model. */
export function vendorName(setting: ModelSource): string {
  const id = vendor(setting);
  return vendors[id]?.name ?? id;
}
