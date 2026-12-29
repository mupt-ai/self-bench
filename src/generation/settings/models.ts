import type { CredentialInfo } from "../../db/credentials.js";
import { type CatalogModel, catalogModel } from "../../gateway/catalog.js";
import { credentialRoute } from "../../gateway/link-routes.js";
import { isGateway } from "../../gateway/registry.js";
import { modelRoutes, routeFor } from "../../gateway/routing.js";

/** The credential a generation model runs on. */
export type GenerationCredential = Pick<CredentialInfo, "kind" | "auth">;

/**
 * Generation offers the run page's models: the curated catalog plus every model the gateways
 * list (evaluationCatalog). Authoring and verification run in Pi, which every route drives: a
 * model's native provider key (OpenAI or Anthropic), and any gateway that serves it.
 */
export function generationModel(id: string): CatalogModel | undefined {
  return catalogModel(id);
}

/** Whether a stored credential can run a model in Pi: an API key Pi calls a provider with. */
export function isGenerationCredential({ kind, auth }: GenerationCredential): boolean {
  return auth === "api-key" && (kind === "openai" || kind === "anthropic" || isGateway(kind));
}

export function generationCredentialRuns(
  model: CatalogModel,
  credential: GenerationCredential,
): boolean {
  // Pi calls a provider with one key; Bedrock's AWS signing goes only through the gateway.
  if (!isGenerationCredential(credential)) return false;
  return !!credentialRoute(model, credential)?.harnesses.includes("pi");
}

/**
 * Whether managed access, which is OpenRouter behind a platform key, can run the model: whether
 * OpenRouter serves it, which every catalog model records in its gateway ids.
 */
export function managedRuns(model: CatalogModel): boolean {
  return !!model.gateways?.openrouter;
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
