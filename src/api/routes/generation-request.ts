import { managedOffer } from "../../contracts/config/managed.js";
import {
  type GenerationReference,
  generationSelectionSchema,
  generationSettingsSchema,
} from "../../contracts/generation.js";
import type { BillingStore } from "../../db/billing.js";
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
import { BadRequestError, HttpError } from "../../lib/http-error.js";

type Requested =
  | { readonly generation?: GenerationReference }
  | { readonly status: number; readonly body: Record<string, unknown> };

/**
 * A task start's generation settings, checked against the workspace's credentials and billing,
 * with both stages' models resolved; or the refusal to send. Undefined settings are allowed only
 * where the site stores no credentials.
 */
export async function requestedGeneration(
  options: { readonly vault?: Vault; readonly billing?: BillingStore },
  scope: { readonly orgId: number; readonly repoId: number },
  raw: unknown,
  localOwner?: number,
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
    const { credentials } = options.vault;
    const credential = await checkGenerationCredentials(
      credentials,
      scope.orgId,
      parsed.data,
      managedOffer(),
      process.env,
      localOwner !== undefined,
    );
    if (parsed.data.modelAccess === "local") {
      if (!localOwner) throw new BadRequestError("Only the owner can start a local batch.");
      generation = {
        ownerId: scope.orgId,
        ...scope,
        settings: generationSettingsSchema.parse(parsed.data),
        localOwner,
      };
    } else {
      const catalog = evaluationCatalog();
      const defaults = defaultGenerationModels(
        parsed.data,
        credential ? [...catalog, ...linkedCatalogModels(catalog, [credential])] : catalog,
        credential,
      );
      if (!defaults)
        throw new BadRequestError(
          "Choose available author and verifier models for this connection.",
        );
      const settings = { ...parsed.data, ...defaults };
      const routes = await generationRoutes(credentials, scope.orgId, settings);
      generation = { ownerId: scope.orgId, ...scope, settings, routes };
    }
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
