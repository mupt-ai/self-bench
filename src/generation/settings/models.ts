import type { CredentialInfo } from "../../db/credentials.js";
import { type CatalogModel, catalogModel } from "../../gateway/catalog.js";
import { credentialRoute, linkedOnly } from "../../gateway/link-routes.js";
import { isGateway } from "../../gateway/registry.js";
import { modelRoutes, routeFor } from "../../gateway/routing.js";

/** The credential a generation model runs on. */
export type GenerationCredential = Pick<
  CredentialInfo,
  "kind" | "auth" | "linkModels" | "subscription"
>;

/** Whether a credential is a member's private Codex subscription, which can fund task generation. */
export function isCodexGenerationSubscription(credential: GenerationCredential): boolean {
  return (
    credential.kind === "dari-link" &&
    credential.auth === "codex-login" &&
    credential.subscription === "openai_codex"
  );
}

/**
 * Generation offers the run page's models: the curated catalog plus every model the gateways
 * list (evaluationCatalog), and any Codex-only model listed on a connected Codex subscription.
 * Authoring and verification run in Pi, driven by a native provider key (OpenAI or Anthropic),
 * any gateway that serves the model, or a member's private Codex subscription via the gateway.
 */
export function generationModel(
  id: string,
  credential?: GenerationCredential,
): CatalogModel | undefined {
  return catalogModel(id) ?? (credential ? linkedOnly(id, credential) : undefined);
}

/** Whether a stored credential can run a model in generation: a provider/gateway API key or Codex subscription. */
export function isGenerationCredential(credential: GenerationCredential): boolean {
  const { kind, auth } = credential;
  return (
    (auth === "api-key" && (kind === "openai" || kind === "anthropic" || isGateway(kind))) ||
    isCodexGenerationSubscription(credential)
  );
}

export function generationCredentialRuns(
  model: CatalogModel,
  credential: GenerationCredential,
): boolean {
  // Pi calls a provider with one key; Bedrock's AWS signing goes only through the gateway,
  // and Claude Code subscriptions are evaluation-only.
  if (!isGenerationCredential(credential)) return false;
  const route = credentialRoute(model, credential);
  if (isCodexGenerationSubscription(credential))
    return !!route && route.model.startsWith("openai/");
  return !!route?.harnesses.includes("pi");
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
