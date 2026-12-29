import { credentialRoute } from "../../gateway/link-routes.js";
import type { GatewayId } from "../../gateway/registry.js";
import { BadRequestError } from "../../lib/http-error.js";
import {
  type GenerationCredential,
  generationCredentialRuns,
  generationModel,
  isCodexGenerationSubscription,
  managedRuns,
} from "./models.js";

/**
 * Resolves the provider and model id for one stage's model under the selected credential, or
 * under managed access (no credential), which is OpenRouter behind a platform key. Codex
 * subscriptions resolve to `openai-codex` with the canonical `openai/<model>` id served through
 * SelfBench's gateway.
 */
export function generationModelRoute(
  id: string,
  credential: GenerationCredential | undefined,
): { provider: "openai" | "openai-codex" | "anthropic" | GatewayId; model: string } {
  if (credential?.subscription === "anthropic_claude_code")
    throw new BadRequestError(
      "Claude Code subscriptions cannot be used for task generation. Use a Codex subscription or a model API key.",
    );
  const model = generationModel(id, credential);
  if (!model) throw new BadRequestError(`Unknown generation model ${id}`);
  const runs = credential ? generationCredentialRuns(model, credential) : managedRuns(model);
  const route = runs ? credentialRoute(model, credential ?? { kind: "openrouter" }) : undefined;
  if (credential && isCodexGenerationSubscription(credential)) {
    if (!route || !route.model.startsWith("openai/"))
      throw new BadRequestError(`${model.label} cannot run on this Codex subscription.`);
    return { provider: "openai-codex", model: route.model };
  }
  // Catalog models never route to a custom endpoint, nor run Pi on Meta's own key, Bedrock
  // or a retired sign-in (generationCredentialRuns); the check narrows the provider.
  if (
    !route ||
    route.provider === "custom" ||
    route.provider === "meta" ||
    route.provider === "amazon-bedrock" ||
    route.provider === "dari" ||
    route.provider === "dari-link"
  )
    throw new BadRequestError(`${model.label} cannot run on this credential`);
  return { provider: route.provider, model: route.model };
}
