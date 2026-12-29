import { managedOffer } from "../../contracts/config/managed.js";
import { type GenerationReference, generationSelectionSchema } from "../../contracts/generation.js";
import type { BillingStore } from "../../db/billing.js";
import type { User } from "../../db/users.js";
import type { Vault } from "../../db/vault.js";
import { evaluationCatalog } from "../../gateway/catalog.js";
import { linkedCatalogModels } from "../../gateway/link-routes.js";
import { managedBillingRefusal } from "../../generation/billing/eligibility.js";
import {
  checkGenerationCredentials,
  GENERATION_REQUIRED,
  generationRoutes,
} from "../../generation/settings/credentials.js";
import { defaultGenerationModels } from "../../generation/settings/defaults.js";
import { isCodexGenerationSubscription } from "../../generation/settings/models.js";
import { BadRequestError, HttpError } from "../../lib/http-error.js";

export type Requested =
  | { readonly generation?: GenerationReference }
  | { readonly status: number; readonly body: Record<string, unknown> };

/**
 * A task start's generation settings, checked against the workspace's credentials (and the
 * caller's own private Codex subscription) and billing, with both stages' models resolved; or the
 * refusal to send. Undefined settings are allowed only where the site stores no credentials.
 */
export async function requestedGeneration(
  options: { readonly vault?: Vault; readonly billing?: BillingStore },
  scope: { readonly orgId: number; readonly repoId: number },
  raw: unknown,
  user?: User,
): Promise<Requested> {
  const parsed = raw === undefined ? undefined : generationSelectionSchema.safeParse(raw);
  if (parsed && !parsed.success)
    return {
      status: 400,
      body: { error: "Choose valid generation models, reasoning, sandbox, and credentials." },
    };
  if (!parsed?.success)
    return options.vault ? { status: 400, body: { error: GENERATION_REQUIRED } } : {};
  if (!options.vault)
    return { status: 503, body: { error: "Generation credential storage is not configured." } };
  let generation: GenerationReference;
  try {
    const access = user ? { user } : {};
    const credential = await checkGenerationCredentials(
      options.vault,
      scope.orgId,
      parsed.data,
      managedOffer(),
      process.env,
      access,
    );
    const subscriptionUserId =
      credential && isCodexGenerationSubscription(credential) ? user?.id : undefined;
    if (credential && isCodexGenerationSubscription(credential) && subscriptionUserId === undefined)
      throw new BadRequestError("Private Codex subscription requires an authenticated member.");
    const baseCatalog = evaluationCatalog();
    const catalog = credential
      ? [...baseCatalog, ...linkedCatalogModels(baseCatalog, [credential])]
      : baseCatalog;
    const defaults = defaultGenerationModels(parsed.data, catalog, credential);
    if (!defaults)
      throw new BadRequestError("Choose available author and verifier models for this connection.");
    const settings = { ...parsed.data, ...defaults };
    const routes = await generationRoutes(options.vault, scope.orgId, settings, {
      ...access,
      ...(subscriptionUserId !== undefined ? { subscriptionUserId } : {}),
    });
    generation = {
      ownerId: scope.orgId,
      ...scope,
      ...(subscriptionUserId !== undefined ? { subscriptionUserId } : {}),
      settings,
      routes,
    };
  } catch (error) {
    if (error instanceof HttpError) {
      return { status: error.status, body: { error: error.message } };
    }
    throw error;
  }
  const refusal = managedBillingRefusal(
    generation.settings,
    options.billing ? await options.billing.status(scope.orgId) : undefined,
  );
  return refusal ? { status: 403, body: refusal } : { generation };
}
