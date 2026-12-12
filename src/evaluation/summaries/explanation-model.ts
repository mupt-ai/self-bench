import { z } from "zod";
import { validateEndpoint } from "../../db/credential-endpoints.js";
import type { CredentialInfo } from "../../db/credentials.js";
import { catalogModel } from "../../gateway/catalog.js";
import { piModelsFiles } from "../../gateway/pi-models.js";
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

/**
 * Only API keys, never sandbox credentials or subscription sign-ins, fund an explanation. A custom
 * endpoint's `headers` reach Pi as variables (`env`), never written into models.json: Pi runs a
 * value starting with `!` as a command and expands `$NAME` in it.
 */
export function explanationModel(
  credential: CredentialInfo,
  id: string,
  env: NodeJS.ProcessEnv,
  headers?: Record<string, string>,
) {
  if (credential.auth !== "api-key")
    throw new BadRequestError("Choose a model API key, not a sign-in.");
  if (credential.kind === "custom") {
    const sent = Object.entries(headers ?? {});
    return {
      provider: "custom",
      model: id,
      summaryModel: id,
      thinking: "default",
      env: Object.fromEntries(sent.map(([, value], index) => [`SELFBENCH_HEADER_${index}`, value])),
      models: JSON.stringify({
        providers: {
          custom: {
            api: "openai-completions",
            baseUrl: validateEndpoint(credential.endpoint ?? "", env),
            apiKey: "$OPENAI_API_KEY",
            ...(sent.length
              ? {
                  headers: Object.fromEntries(
                    sent.map(([name], index) => [name, `$SELFBENCH_HEADER_${index}`]),
                  ),
                }
              : {}),
            models: [modelDefinition(id, id, false)],
          },
        },
      }),
    };
  }
  const catalog = catalogModel(id);
  const route = catalog && routeFor(catalog, credential.kind);
  if (!route?.harnesses.includes("pi"))
    throw new BadRequestError("This model cannot run on the selected API key.");
  const files = piModelsFiles(route.provider, route.model);
  return {
    provider: route.provider,
    model: route.model,
    summaryModel: id,
    thinking: defaultThinking(thinkingOptions(route, ["pi"])),
    env: {} as Record<string, string>,
    models:
      files?.models ??
      JSON.stringify({
        providers: {
          [route.provider]: {
            models: [modelDefinition(route.model, route.label, !!route.thinking?.length)],
          },
        },
      }),
  };
}

/**
 * The header values redacted with the key: those long enough to be a credential (a gateway's key).
 * A short one (a LiteLLM tag such as `team-a`) is an ordinary word, which redaction would cut out of
 * the material and the answer wherever it appears.
 */
export function headerSecrets(selected?: { env: Record<string, string> }): string[] {
  return Object.values(selected?.env ?? {}).filter((value) => value.length >= 16);
}

function modelDefinition(id: string, name: string, reasoning: boolean) {
  return {
    id,
    name,
    reasoning,
    input: ["text"],
    contextWindow: 128_000,
    maxTokens: 16_384,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}
