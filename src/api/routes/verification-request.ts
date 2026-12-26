import { z } from "zod";
import type { SelfBenchConfig } from "../../contracts/config/index.js";
import { managedOffer } from "../../contracts/config/managed.js";
import { LOCAL_DOCKER_SANDBOX } from "../../contracts/config/providers.js";
import { generationSettingsSchema } from "../../contracts/generation.js";
import type { BillingStore } from "../../db/billing.js";
import type { Vault } from "../../db/vault.js";
import { managedBillingRefusal } from "../../generation/billing/eligibility.js";
import { checkSandboxCredentials } from "../../generation/settings/credentials.js";
import { HttpError } from "../../lib/http-error.js";
import type { Requested } from "./generation-request.js";

/** Wire format also fits the pinned dari-docs client's opaque generation JSON field. */
const selection = z
  .object({
    verificationOnly: z.literal(true),
    sandbox: z.enum(["managed", "docker", "modal", "vercel", "e2b", "daytona"]),
    sandboxCredentialId: z.union([
      z.uuid(),
      z.literal("managed-sandbox"),
      z.literal(LOCAL_DOCKER_SANDBOX),
    ]),
    sandboxImage: z.string().trim().min(1).max(512).optional(),
  })
  .strict();

export async function requestedVerification(
  options: {
    readonly vault?: Vault;
    readonly billing?: BillingStore;
    readonly config?: SelfBenchConfig;
  },
  scope: { readonly orgId: number; readonly repoId: number },
  raw: unknown,
): Promise<Requested> {
  const parsed = selection.safeParse(raw);
  if (!parsed.success)
    return { status: 400, body: { error: "Choose a valid sandbox and credential." } } as const;
  if (!options.vault)
    return { status: 503, body: { error: "Credential storage is not configured." } } as const;
  const { sandbox, sandboxCredentialId } = parsed.data;
  if (
    (sandbox === "managed" && sandboxCredentialId !== "managed-sandbox") ||
    (sandbox === "docker" && sandboxCredentialId !== LOCAL_DOCKER_SANDBOX) ||
    (sandbox !== "managed" &&
      sandbox !== "docker" &&
      !z.uuid().safeParse(sandboxCredentialId).success)
  )
    return { status: 400, body: { error: "Choose a valid sandbox credential." } } as const;
  // Existing run records require authoring fields. These inert placeholders are never resolved,
  // and verificationOnly runs are forbidden from starting model agents by the worker.
  const configuredImage =
    options.config?.execution.kind === "vercel"
      ? options.config.execution.image
      : process.env.SELFBENCH_VERCEL_IMAGE;
  const parsedSettings = generationSettingsSchema.safeParse({
    authorModel: "verification-only",
    verifierModel: "verification-only",
    reasoning: "low",
    modelAccess: "managed",
    sandbox,
    ...(sandbox === "vercel" && (parsed.data.sandboxImage || configuredImage)
      ? { sandboxImage: parsed.data.sandboxImage || configuredImage }
      : {}),
    ...(sandbox !== "managed" && sandbox !== "docker"
      ? {
          sandboxCredentialId,
          harborEnvironment: sandbox,
          harborCredentialId: sandboxCredentialId,
        }
      : {}),
  });
  if (!parsedSettings.success)
    return {
      status: 400,
      body: { error: parsedSettings.error.issues[0]?.message ?? "Invalid sandbox settings." },
    };
  const settings = parsedSettings.data;
  try {
    await checkSandboxCredentials(options.vault.credentials, scope.orgId, settings, managedOffer());
  } catch (error) {
    if (error instanceof HttpError)
      return { status: error.status, body: { error: error.message } } as const;
    throw error;
  }
  const refusal = managedBillingRefusal(
    { modelAccess: "credential", sandbox },
    options.billing ? await options.billing.status(scope.orgId) : undefined,
  );
  return refusal
    ? ({ status: 403, body: refusal } as const)
    : { generation: { verificationOnly: true as const, ownerId: scope.orgId, ...scope, settings } };
}
