import type {
  GenerationReference,
  GenerationRoute,
  GenerationSettings,
} from "../../contracts/generation.js";
import type { CredentialStore } from "../../db/credentials.js";
import { BadRequestError } from "../../lib/http-error.js";
import { generationModelRoute } from "./model-route.js";
import {
  generationCredentialRuns,
  generationModel,
  isCodexGenerationSubscription,
  managedModelPricing,
  managedRuns,
} from "./models.js";
import { generationPiModels } from "./pi-models.js";
import {
  type GenerationCredentialAccess,
  type GenerationVault,
  resolveGenerationModelCredential,
} from "./subscription.js";

/**
 * Resolves both stages' models against the live catalog at submission, refusing a model it no
 * longer offers or the run's model access cannot run. The run keeps the result (its `routes`).
 */
export async function generationRoutes(
  store: CredentialStore | GenerationVault,
  orgId: number,
  settings: GenerationSettings,
  access: GenerationCredentialAccess = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<NonNullable<GenerationReference["routes"]>> {
  const resolved =
    settings.modelAccess === "managed"
      ? undefined
      : await resolveGenerationModelCredential(
          store,
          orgId,
          settings.modelCredentialId ?? "",
          env,
          access,
        );
  const credential = resolved?.credential;
  if (settings.modelAccess !== "managed" && !credential)
    throw new BadRequestError("Model credential is unavailable.");
  const route = (id: string): GenerationRoute => {
    const model = generationModel(id, credential);
    if (!model) throw new BadRequestError(`${id} is not an available model.`);
    if (!credential && !managedRuns(model))
      throw new BadRequestError(`${model.label} is not available with managed models.`);
    if (credential && !generationCredentialRuns(model, credential))
      throw new BadRequestError(
        isCodexGenerationSubscription(credential)
          ? `${model.label} cannot run on this Codex subscription.`
          : "Choose a model credential that can run both the author and verifier models.",
      );
    const resolvedRoute = generationModelRoute(id, credential);
    if (
      credential &&
      isCodexGenerationSubscription(credential) &&
      model.thinking?.length &&
      !model.thinking.includes(settings.reasoning)
    )
      throw new BadRequestError(
        `${model.label} does not support ${settings.reasoning} reasoning on this Codex subscription.`,
      );
    const files = generationPiModels(id, resolvedRoute.provider, resolvedRoute.model);
    const pricing = managedModelPricing(id);
    return {
      ...resolvedRoute,
      ...(files ? { piModels: files } : {}),
      ...(pricing
        ? {
            rates: {
              input: pricing.input,
              output: pricing.output,
              cacheRead: pricing.cacheRead,
              cacheWrite: pricing.cacheWrite,
            },
          }
        : {}),
    };
  };
  return { author: route(settings.authorModel), verifier: route(settings.verifierModel) };
}

/** The Pi provider and provider-specific model id one stage's model invocation uses. */
export async function stageAuthoring(
  store: CredentialStore | GenerationVault,
  reference: GenerationReference,
  stage: "author" | "verifier",
  env: NodeJS.ProcessEnv = process.env,
): Promise<GenerationRoute & { reasoningEffort: string }> {
  const settings = reference.settings;
  const resolved = reference.routes?.[stage];
  if (resolved) return { ...resolved, reasoningEffort: settings.reasoning };
  // Runs submitted before routes were frozen resolve against the live catalog.
  const model = stage === "verifier" ? settings.verifierModel : settings.authorModel;
  const found =
    settings.modelAccess === "managed"
      ? undefined
      : await resolveGenerationModelCredential(
          store,
          reference.orgId ?? reference.ownerId,
          settings.modelCredentialId ?? "",
          env,
          {
            ...(reference.subscriptionUserId !== undefined
              ? { subscriptionUserId: reference.subscriptionUserId }
              : {}),
          },
        );
  if (settings.modelAccess !== "managed" && !found)
    throw new Error("Model credential is unavailable.");
  return { ...generationModelRoute(model, found?.credential), reasoningEffort: settings.reasoning };
}
