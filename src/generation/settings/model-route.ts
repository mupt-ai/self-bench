import { dariRequestName } from "../../gateway/dari-link/connection.js";
import { credentialRoute } from "../../gateway/link-routes.js";
import type { GatewayId } from "../../gateway/registry.js";
import { BadRequestError } from "../../lib/http-error.js";
import {
  type GenerationCredential,
  generationCredentialRuns,
  generationModel,
  managedRuns,
} from "./models.js";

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
