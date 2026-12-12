import type { CatalogProvider } from "../contracts/evaluation.js";
import {
  findModel,
  longContextOf,
  type Model,
  type ModelPricing,
  models,
  nativePricing,
  type ThinkingLevel,
} from "../contracts/models.js";
import { BEDROCK, bedrockModelId, bedrockPricing } from "../model-gateways/bedrock.js";
import {
  catalogModelId,
  type GatewayId,
  gatewayIds,
  gatewayModelId,
  gatewayPricing,
  gatewayServes,
  gateways,
  isGateway,
  type ListedModel,
  listedModels,
} from "../model-gateways/index.js";
import type { Harness } from "./models.js";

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
 * The curated models, which keep their short ids and their vendors' own credentials, and run
 * through every gateway.
 */
export const catalog: CatalogModel[] = models.map((model) => {
  const provider = model.vendor ?? "openrouter";
  return {
    id: model.id,
    provider,
    model: model.vendor ? model.id : model.openRouter,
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
    catalog.map((model) => [findModel(model.id)?.openRouter ?? model.id, served(model)]),
  );
  const ownLevels = new Set(catalog.filter((model) => model.thinking).map((model) => model.id));
  const merged = new Map<string, CatalogModel>();
  /** Catalog ids by name, for a model a later gateway lists under an id of its own. */
  const named = new Map<string, string[]>();
  for (const [id, model] of curated) addName(named, model.label, id);
  for (const gateway of gatewayIds) {
    const listed = listedModels(gateway);
    const exact = new Set(listed.map((entry) => catalogModelId(gateway, entry.id)));
    // A vendor's name, as this gateway lists it: "mistralai/mistral large 4".
    const vendorName = (entry: ListedModel) =>
      `${catalogModelId(gateway, entry.id).split("/")[0]}/${nameKey(entry.label)}`;
    const names = new Map<string, number>();
    for (const entry of listed)
      names.set(vendorName(entry), (names.get(vendorName(entry)) ?? 0) + 1);
    // A curated model's route here, by the id this gateway gives it. A vendor alias can read that
    // id as another catalog id: Vercel's meta is OpenRouter's meta-llama, but its Muse is meta's.
    const routed = new Map(
      [...curated, ...merged].flatMap(([key, model]) => {
        const route = model.gateways?.[gateway];
        return route ? [[route, key] as const] : [];
      }),
    );
    for (const entry of listed) {
      let id = catalogModelId(gateway, entry.id);
      const claimed = routed.get(entry.id);
      if (!merged.has(id) && !curated.has(id) && claimed) id = claimed;
      // A name stands for one model only where it is unambiguous: this gateway lists the vendor's
      // name once, and exactly one other model of that vendor and name, which this gateway does
      // not list by id, awaits a route here. Otherwise listing order would pick the pair.
      else if (!merged.has(id) && !curated.has(id) && names.get(vendorName(entry)) === 1) {
        const entryVendors = vendors({ [gateway]: entry.id });
        const [twin, ...others] = (named.get(nameKey(entry.label)) ?? []).filter((candidate) => {
          const routes = (merged.get(candidate) ?? curated.get(candidate))?.gateways ?? {};
          return (
            !routes[gateway] &&
            !exact.has(candidate) &&
            [...vendors(routes)].some((vendor) => entryVendors.has(vendor))
          );
        });
        if (twin && others.length === 0) id = twin;
      }
      const known = merged.get(id) ?? curated.get(id);
      curated.delete(id);
      const model: CatalogModel = {
        ...(known ?? {
          id,
          provider: gateway,
          model: entry.id,
          label: entry.label,
          harnesses: ["pi"],
          source: gateways[gateway].modelPage(entry.id),
        }),
        gateways: { ...known?.gateways, [gateway]: entry.id },
      };
      if (!ownLevels.has(model.id)) {
        const levels = entry.thinking ? [...entry.thinking] : [];
        model.gatewayThinking = { ...known?.gatewayThinking, [gateway]: levels };
        const shown = known?.thinking ?? (levels.length ? levels : undefined);
        if (shown) model.thinking = shown;
      }
      if (!known) addName(named, entry.label, id);
      merged.set(id, model);
    }
  }
  return [dariRouter, ...[...merged, ...curated].map(([id, model]) => onBedrock(id, model))];
}

/** The catalog by id, as of the gateway listings it was built from. */
let indexed:
  | { listings: readonly (readonly ListedModel[])[]; models: Map<string, CatalogModel> }
  | undefined;

/** The catalog's model by id, curated or listed by a gateway; never the Dari Router. */
export function catalogModel(id: string): CatalogModel | undefined {
  // Building the catalog merges every listing, and generation stages and usage rows look models up
  // often, so it is rebuilt only when a refresh replaces a listing.
  const listings = gatewayIds.map(listedModels);
  if (!indexed || listings.some((listing, index) => listing !== indexed?.listings[index]))
    indexed = {
      listings,
      models: new Map(
        evaluationCatalog()
          .filter((model) => model.provider !== "dari")
          .map((model) => [model.id, model]),
      ),
    };
  return indexed.models.get(id);
}

/**
 * The model with its Bedrock id: by its vendor's own id (`anthropic/claude-opus-5-5`, which
 * OpenRouter spells `claude-opus-5.5`), else by its catalog id as OpenRouter spells it.
 */
function onBedrock(id: string, model: CatalogModel): CatalogModel {
  const vendor = findModel(model.id)?.vendor;
  const bedrock = (vendor && bedrockModelId(`${vendor}/${model.id}`)) || bedrockModelId(id);
  return bedrock ? { ...model, bedrock } : model;
}

/** A name as gateways spell it either way: "Qwen3-14B" is "Qwen3 14B". */
function nameKey(label: string): string {
  return label
    .toLowerCase()
    .replace(/[\s_-]+/g, " ")
    .trim();
}

function addName(named: Map<string, string[]>, label: string, id: string): void {
  const key = nameKey(label);
  named.set(key, [...(named.get(key) ?? []), id]);
}

/**
 * The vendors a model's gateway ids name, as each gateway spells them and as the catalog does:
 * a vendor alias can stand for more than one of OpenRouter's vendors ("meta" and "meta-llama").
 */
function vendors(routes: Partial<Record<GatewayId, string>>): Set<string> {
  return new Set(
    Object.entries(routes).flatMap(([gateway, id]) =>
      [id, catalogModelId(gateway as GatewayId, id)].map((name) => name.split("/")[0] ?? ""),
    ),
  );
}

/** A curated model with routes only on the gateways that serve it. */
function served(model: CatalogModel): CatalogModel {
  const routes = gatewayIds.flatMap((gateway) => {
    const id = model.gateways?.[gateway];
    return id && gatewayServes(gateway, id) ? [[gateway, id] as const] : [];
  });
  return { ...model, gateways: Object.fromEntries(routes) };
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
    ? gatewayPricing(provider, model, entry?.rates?.gateway, longContextOf(entry))
    : entry && nativePricing(entry);
}

/** The model with its reference pricing on its own provider, when the catalog has rates. */
export function withReferencePricing(model: CatalogModel): CatalogModel {
  const pricing = referencePricing(model.id, model.provider, model.model);
  return pricing ? { ...model, pricing } : model;
}

export const hostedSandboxes = ["e2b", "modal", "daytona", "vercel"] as const;
/** What a batch may run on: a cloud provider, or the worker's own Docker where it is allowed. */
export type EvaluationSandboxChoice = "docker" | (typeof hostedSandboxes)[number];
