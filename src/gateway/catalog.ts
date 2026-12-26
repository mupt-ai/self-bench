import { mergeGatewayModels } from "@mupt-ai/dari-gateway/models";
import type { Harness } from "../contracts/harnesses.js";
import {
  type CatalogProvider,
  findModel,
  longContextOf,
  type Model,
  type ModelPricing,
  models,
  nativePricing,
  type ThinkingLevel,
} from "../contracts/models.js";
import {
  BEDROCK,
  bedrockModelId,
  bedrockPricing,
  type GatewayId,
  gatewayIds,
  gatewayModelId,
  gatewayPricing,
  gateways,
  isGateway,
  registry,
} from "./registry.js";

export { catalogVersion } from "../contracts/models.js";
export type { CatalogProvider };

/** Evaluation's view of a catalog model: the credential it runs on and its native harnesses. */
export interface CatalogModel {
  id: string;
  provider: CatalogProvider;
  /** The model id the provider receives. */
  model: string;
  label: string;
  harnesses: Harness[];
  source: string;
  /** The model's id on each gateway that serves it; custom endpoints have none. */
  gateways?: Partial<Record<GatewayId, string>>;
  /** Its id on Amazon Bedrock, when Bedrock serves it (bedrockModelId). */
  bedrock?: string;
  /** Selectable reasoning levels; absent means the provider default only. */
  thinking?: ThinkingLevel[];
  /**
   * For a model the catalog gives no levels, the levels each gateway accepts; its route there
   * offers those, and `thinking` shows the first gateway's.
   */
  gatewayThinking?: Partial<Record<GatewayId, ThinkingLevel[]>>;
  pricing?: ModelPricing;
}

export const dariRouter: CatalogModel = {
  id: "dari/routing",
  provider: "dari",
  model: "routing",
  label: "Dari Router",
  harnesses: ["pi", "codex", "claude-code"],
  source: "https://dari.dev",
  gateways: {},
};

const nativeHarnesses: Record<NonNullable<Model["vendor"]>, Harness[]> = {
  openai: ["codex", "pi"],
  anthropic: ["claude-code", "pi"],
  meta: ["muse-code"],
};

/**
 * The curated models, which keep their catalog ids and their vendors' own credentials, and run
 * through every gateway.
 */
export const catalog: CatalogModel[] = models.map((model) => {
  const provider = model.vendor ?? "openrouter";
  return {
    id: model.id,
    provider,
    model: model.vendor ? (model.nativeModel ?? model.id) : model.openRouter,
    label: model.label,
    harnesses: model.vendor ? [...nativeHarnesses[model.vendor]] : ["pi"],
    source: model.source,
    gateways: Object.fromEntries(
      gatewayIds.map((gateway) => [gateway, gatewayModelId(gateway, model.openRouter)]),
    ),
    ...(model.thinking ? { thinking: [...model.thinking] } : {}),
  };
});

/**
 * Every model the gateways list for agents: each gateway's in its order, frontier first, the
 * earlier gateways' first. A model two gateways list is one entry with a route on each, whether
 * they give it the same id or, where the pairing is unambiguous, only the same vendor and name
 * ("mistralai/mistral-large-4-0" and "mistral/mistral-large-4", both Mistral Large 4). A curated
 * model takes its place in that order and keeps its own levels, or else takes each gateway's;
 * curated models no gateway lists follow at the end. A curated model loses its route on a
 * gateway whose prices have loaded without it. Before the first load it is the curated catalog.
 */
export function evaluationCatalog(): CatalogModel[] {
  const curated = new Map(
    catalog.map((model) => [findModel(model.id)?.openRouter ?? model.id, model]),
  );
  const routes = mergeGatewayModels(
    registry,
    [...curated].map(([id, model]) => ({
      id,
      label: model.label,
      gateways: model.gateways ?? {},
    })),
  );
  const entries = routes.map(({ id, label, gateways: served, listings }) => {
    const known = curated.get(id);
    const first = listings.entries().next().value;
    let model: CatalogModel;
    if (known) model = { ...known, gateways: served };
    else {
      if (!first) throw new Error(`Missing gateway for ${id}`);
      const [provider, entry] = first;
      model = {
        id,
        label,
        provider,
        model: entry.id,
        harnesses: ["pi"],
        source: gateways[provider].modelPage(entry.id),
        gateways: served,
      };
    }
    if (!known?.thinking) {
      for (const [gateway, entry] of listings) {
        const levels = [...(entry.thinking ?? [])];
        model.gatewayThinking ??= {};
        model.gatewayThinking[gateway] = levels;
        if (levels.length) model.thinking ??= levels;
      }
    }
    return onBedrock(id, model);
  });
  return [dariRouter, ...entries];
}

let indexed: { revision: number; models: Map<string, CatalogModel> } | undefined;

/** Cache lookups until the gateway or Bedrock listings change. */
export function catalogModel(id: string): CatalogModel | undefined {
  if (indexed?.revision !== registry.revision) {
    indexed = {
      revision: registry.revision,
      models: new Map(
        evaluationCatalog()
          .filter((model) => model.provider !== "dari")
          .map((model) => [model.id, model]),
      ),
    };
  }
  return indexed.models.get(id) ?? indexed.models.get(findModel(id)?.id ?? id);
}

/**
 * The model with its Bedrock id: by its vendor's own id (`anthropic/claude-opus-5-5`, which
 * OpenRouter spells `claude-opus-5.5`), else by its catalog id as OpenRouter spells it.
 */
function onBedrock(id: string, model: CatalogModel): CatalogModel {
  const vendor = findModel(model.id)?.vendor;
  const bedrock = (vendor && bedrockModelId(`${vendor}/${model.model}`)) || bedrockModelId(id);
  return bedrock ? { ...model, bedrock } : model;
}

/** Reference pricing for catalog model `id` on `provider`, which names it `model`. */
export function referencePricing(
  id: string,
  provider: CatalogProvider,
  model: string,
): ModelPricing | undefined {
  if (provider === BEDROCK) return bedrockPricing(model);
  const entry = findModel(id);
  return isGateway(provider)
    ? gatewayPricing(provider, model, entry?.rates?.gateway, longContextOf(entry), entry?.ratesAsOf)
    : entry && nativePricing(entry);
}

/** The model with its reference pricing on its own provider, when the catalog has rates. */
export function withReferencePricing(model: CatalogModel): CatalogModel {
  const pricing = referencePricing(model.id, model.provider, model.model);
  return pricing ? { ...model, pricing } : model;
}
