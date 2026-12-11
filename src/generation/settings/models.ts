import type { CredentialInfo } from "../../db/credentials.js";
import { type CatalogModel, evaluationCatalog } from "../../evaluation/catalog.js";
import { modelRoutes, routeFor } from "../../evaluation/models.js";
import { credentialRoute, linkedOnly } from "../../evaluation/trials/link-routes.js";
import { dariRequestName } from "../../gateway/dari-link/connection.js";
import { BadRequestError } from "../../lib/http-error.js";
import {
  type GatewayId,
  gatewayIds,
  isGateway,
  type ListedModel,
  listedModels,
  piModelOverrides,
  piModels,
} from "../../model-gateways/index.js";
import type { PiModelsFiles } from "./settings.js";

/** The catalog by id, as of the gateway listings it was built from. */
let indexed:
  | { listings: readonly (readonly ListedModel[])[]; models: Map<string, CatalogModel> }
  | undefined;

/** The credential a generation model runs on: a stored key, or a Dari connection (`dari-link`). */
export type GenerationCredential = Pick<CredentialInfo, "kind" | "auth" | "linkModels">;

/**
 * Generation offers the run page's models: the curated catalog plus every model the gateways
 * list (evaluationCatalog). Authoring and verification run in Pi, which every route drives: a
 * model's native provider key (OpenAI or Anthropic), any gateway that
 * serves it, and a Dari connection's models (`credential`, which only it lists by its own id).
 */
export function generationModel(
  id: string,
  credential?: GenerationCredential,
): CatalogModel | undefined {
  // Building the catalog merges every listing, and stages and usage rows look models up often,
  // so it is rebuilt only when a refresh replaces a listing.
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
  return indexed.models.get(id) ?? linkedOnly(id, credential);
}

/**
 * Whether a stored credential can run the model in Pi. A Dari connection runs what it serves for
 * any app, and so generates; a model only its Claude or Muse plan serves runs on that plan's own
 * agent alone (link-routes.ts), which has no Pi route, so it cannot.
 */
export function generationCredentialRuns(
  model: CatalogModel,
  credential: GenerationCredential,
): boolean {
  // Pi calls a provider with one key; Bedrock's AWS signing goes only through the gateway.
  if (credential.kind === "amazon-bedrock") return false;
  return !!credentialRoute(model, credential)?.harnesses.includes("pi");
}

/**
 * Whether managed access, which is OpenRouter behind a platform key, can run the model: whether
 * OpenRouter serves it, which every catalog model records in its gateway ids.
 */
export function managedRuns(model: CatalogModel): boolean {
  return !!model.gateways?.openrouter;
}

/**
 * Resolves the Pi provider and model id for one stage's model under the selected credential, or
 * under managed access (no credential), which is OpenRouter behind a platform key. Pi names each
 * gateway's provider by its id.
 */
export function generationModelRoute(
  id: string,
  credential: GenerationCredential | undefined,
): { provider: "openai" | "anthropic" | "dari-link" | GatewayId; model: string } {
  const model = generationModel(id, credential);
  if (!model) throw new BadRequestError(`Unknown generation model ${id}`);
  const runs = credential ? generationCredentialRuns(model, credential) : managedRuns(model);
  const route = runs ? credentialRoute(model, credential ?? { kind: "openrouter" }) : undefined;
  // Catalog models never route to a custom endpoint, nor run Pi on Meta's own key or Bedrock
  // (generationCredentialRuns); the check narrows the provider.
  if (
    !route ||
    route.provider === "custom" ||
    route.provider === "meta" ||
    route.provider === "amazon-bedrock" ||
    route.provider === "dari"
  )
    throw new BadRequestError(`${model.label} cannot run on this credential`);
  // A Dari connection's model is named as its gateway serves it (dari/model/<id>).
  return route.provider === "dari-link"
    ? { provider: "dari-link", model: dariRequestName(route.model) }
    : { provider: route.provider, model: route.model };
}

/** OpenRouter's rates, which managed generation runs through and is billed at. */
export function managedModelPricing(id: string) {
  const model = generationModel(id);
  return model && routeFor(model, "openrouter")?.pricing;
}

/**
 * Reference rates for cost estimates: OpenRouter's, or another gateway's for a model only it
 * serves, which a credential on that gateway can still run.
 */
export function generationModelPricing(id: string) {
  const model = generationModel(id);
  return (
    managedModelPricing(id) ??
    (model &&
      modelRoutes(model).find((route) => isGateway(route.provider) && route.pricing)?.pricing)
  );
}

/** Pi's models.json for the gateway's model `id`, when its listing describes the model to Pi. */
export function piModelsFiles(provider: string, id: string): PiModelsFiles | undefined {
  if (!isGateway(provider)) return undefined;
  const models = piModels(provider, id);
  if (!models) return undefined;
  const overrides = piModelOverrides(provider, id);
  return {
    models: JSON.stringify(models),
    ...(overrides ? { overrides: JSON.stringify(overrides) } : {}),
  };
}
