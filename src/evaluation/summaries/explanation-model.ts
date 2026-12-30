import { z } from "zod";
import type { ThinkingLevel } from "../../contracts/models.js";
import { validateEndpoint } from "../../db/credential-endpoints.js";
import type { CredentialInfo } from "../../db/credentials.js";
import { catalogModel } from "../../gateway/catalog.js";
import { defaultThinking, routeFor, thinkingOptions } from "../../gateway/routing.js";
import { BadRequestError } from "../../lib/http-error.js";

export const explanationSelectionSchema = z.strictObject({
  credentialId: z.uuid(),
  model: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:/+-]*$/),
});

/** A custom endpoint's output limit, which it does not say: one most models take. */
const CUSTOM_MAX_TOKENS = 16_384;

/**
 * How the model gateway names a chosen model on the credential, and the effort it runs at. Only
 * API keys, never sandbox credentials or subscription sign-ins, fund an explanation.
 */
export function explanationModel(
  credential: CredentialInfo,
  id: string,
  env: NodeJS.ProcessEnv,
): { model: string; thinking: ThinkingLevel; maxTokens?: number } {
  if (credential.auth !== "api-key")
    throw new BadRequestError("Choose a model API key, not a sign-in.");
  if (credential.kind === "custom") {
    validateEndpoint(credential.endpoint ?? "", env);
    return { model: `custom/${id}`, thinking: "default", maxTokens: CUSTOM_MAX_TOKENS };
  }
  const catalog = catalogModel(id);
  const route = catalog && routeFor(catalog, credential.kind);
  if (!route?.harnesses.includes("pi"))
    throw new BadRequestError("This model cannot run on the selected API key.");
  return {
    model: `${route.provider}/${route.model}`,
    thinking: defaultThinking(thinkingOptions(route, ["pi"])),
  };
}

/**
 * The header values redacted with the key: those long enough to be a credential (a gateway's key).
 * A short one (a LiteLLM tag such as `team-a`) is an ordinary word, which redaction would cut out of
 * the material and the answer wherever it appears.
 */
export function headerSecrets(headers?: Readonly<Record<string, string>>): string[] {
  return Object.values(headers ?? {}).filter((value) => value.length >= 16);
}
