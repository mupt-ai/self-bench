import { isDeepStrictEqual } from "node:util";
import {
  MANAGED_E2B_TEMPLATE_OWNER,
  type ManagedOffer,
  managedHarborEnvironment,
  managedModalEnvironment,
  managedModelKey,
  managedOffer,
  managedSandboxCredentials,
} from "../../contracts/config/managed.js";
import {
  executionBackendLabels,
  type HostedExecutionBackend,
  type HostedHarborEnvironment,
  harborEnvironmentLabels,
} from "../../contracts/config/providers.js";
import {
  credentialedSandbox,
  type GenerationReference,
  type GenerationSettings,
} from "../../contracts/generation.js";
import type { CredentialStore } from "../../db/credentials.js";
import { type EncryptedRecordStore, orgRecords } from "../../db/encrypted-records.js";
import type { Vault } from "../../db/vault.js";
import { gateways, modelApiKeyVariable } from "../../gateway/registry.js";
import { BadRequestError } from "../../lib/http-error.js";
import { DOCKER_SANDBOX_DISABLED, dockerSandboxAllowed } from "../../sandbox/local-docker.js";
import {
  providerCredentialEnvironment,
  WORKER_PROVIDER_CREDENTIALS,
} from "../../sandbox/provider-environment.js";
import type { SandboxRuntimeOwner } from "../../sandbox/runtime-image.js";
import { isGenerationCredential } from "./models.js";
import { generationRecordPath, readGenerationGitHubToken } from "./records.js";
import {
  credentialStoreOf,
  type GenerationCredentialAccess,
  type GenerationVault,
  resolveGenerationModelCredential,
} from "./subscription.js";

export { generationRoutes, stageAuthoring } from "./routes.js";

type AccessSettings = Omit<GenerationSettings, "authorModel" | "verifierModel">;

type ProviderCredential =
  | { role: "sandbox"; id: string | undefined; kind: HostedExecutionBackend }
  | { role: "harbor"; id: string | undefined; kind: HostedHarborEnvironment };

const credentialLabels = { ...harborEnvironmentLabels, ...executionBackendLabels };

/**
 * A run without generation settings uses the worker's own sandbox backend and credentials, which
 * only a single-user stack may do. Wherever the site stores credentials, every run names its own.
 */
export const GENERATION_REQUIRED =
  "Choose generation models, reasoning, sandbox, and credentials for this run.";

/** The generation sandbox credential plus its separate Harbor credential. */
function sandboxCredentials(settings: AccessSettings): ProviderCredential[] {
  const credentials: ProviderCredential[] = [];
  if (!credentialedSandbox(settings.sandbox)) return credentials;
  credentials.push({ role: "sandbox", id: settings.sandboxCredentialId, kind: settings.sandbox });
  if (settings.harborEnvironment)
    credentials.push({
      role: "harbor",
      id: settings.harborCredentialId,
      kind: settings.harborEnvironment,
    });
  return credentials;
}

export {
  generationRecordPath,
  readGenerationGitHubToken,
  saveGenerationGitHubToken,
  saveGenerationRecords,
} from "./records.js";

/** The organization whose credentials a run uses. */
function credentialOrg(reference: GenerationReference): number {
  return reference.orgId ?? reference.ownerId;
}

/**
 * A managed-sandbox run's runtime lives in the platform's own E2B account, shared across
 * organizations (so its build lock is global); otherwise in the run's sandbox credential account.
 */
export function generationRuntimeOwner(
  reference: GenerationReference,
  records: EncryptedRecordStore,
): SandboxRuntimeOwner {
  return reference.settings.sandbox === "managed"
    ? { credentialId: MANAGED_E2B_TEMPLATE_OWNER, records }
    : {
        credentialId: reference.settings.sandboxCredentialId,
        records: orgRecords(records, credentialOrg(reference)),
      };
}

/**
 * Validates the selected credentials; managed selections only require the offered flag. Which
 * models those credentials run is settled at submission (generationRoutes), so a run in progress
 * never depends on the gateways still listing its models.
 */
export async function checkGenerationCredentials(
  store: CredentialStore | GenerationVault,
  orgId: number,
  settings: AccessSettings,
  offer: ManagedOffer,
  env: NodeJS.ProcessEnv = process.env,
  access: GenerationCredentialAccess = {},
) {
  const credentials = credentialStoreOf(store);
  let resolved: Awaited<ReturnType<typeof resolveGenerationModelCredential>>;
  if (settings.modelAccess === "managed") {
    if (!offer.models)
      throw new BadRequestError("Managed models are not available on this deployment.");
  } else {
    resolved = await resolveGenerationModelCredential(
      store,
      orgId,
      settings.modelCredentialId ?? "",
      env,
      access,
    );
    if (!resolved || !isGenerationCredential(resolved.credential))
      throw new BadRequestError(
        "Choose a model credential that can run both the author and verifier models.",
      );
  }
  await checkSandboxCredentials(credentials, orgId, settings, offer, env);
  return resolved?.credential;
}

/** Validate only the resources used for compiling and checking a frozen draft. */
export async function checkSandboxCredentials(
  credentials: CredentialStore,
  orgId: number,
  settings: AccessSettings,
  offer: ManagedOffer,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (settings.sandbox === "managed" && !offer.sandbox)
    throw new BadRequestError("Managed sandboxes are not available on this deployment.");
  if (settings.sandbox === "docker" && !dockerSandboxAllowed(env))
    throw new BadRequestError(DOCKER_SANDBOX_DISABLED);
  for (const { id, kind } of sandboxCredentials(settings)) {
    const sandbox = await credentials.find(orgId, id ?? "");
    if (sandbox?.kind !== kind || sandbox.auth !== "api-key")
      throw new BadRequestError(`Choose a ${credentialLabels[kind]} credential from your account.`);
  }
}

/** Resolves this run's environment, including only the selected stage's model credential. */
export async function generationEnvironment(
  vault: Pick<Vault, "records" | "credentials"> & Partial<Pick<Vault, "memberRecords">>,
  runId: string,
  reference: GenerationReference,
  base: NodeJS.ProcessEnv,
  /** Managed runs: the Harbor environment stamped on the run at creation. */
  managedHarbor: "modal" | "e2b" = managedHarborEnvironment(base),
): Promise<NodeJS.ProcessEnv> {
  const { records, credentials } = vault;
  const saved = await records.read<GenerationReference>(generationRecordPath(runId));
  if (!saved || !isDeepStrictEqual(saved.value, reference))
    throw new Error("Generation does not match its saved configuration.");
  const orgId = credentialOrg(reference);
  if (reference.verificationOnly)
    await checkSandboxCredentials(credentials, orgId, reference.settings, managedOffer(base), base);
  else
    await checkGenerationCredentials(vault, orgId, reference.settings, managedOffer(base), base, {
      ...(reference.subscriptionUserId !== undefined
        ? { subscriptionUserId: reference.subscriptionUserId }
        : {}),
    });
  const settings = reference.settings;
  const env: NodeJS.ProcessEnv = { ...base };
  delete env.OPENAI_API_KEY;
  delete env.ANTHROPIC_API_KEY;
  delete env.META_API_KEY;
  for (const { keyVariable } of Object.values(gateways)) delete env[keyVariable];
  delete env.SELFBENCH_MANAGED_OPENROUTER_API_KEY;
  const github = await readGenerationGitHubToken(records, runId);
  if (github) env.GH_TOKEN = github;
  if (reference.verificationOnly || reference.subscriptionUserId !== undefined) {
    // Environment checks need no model key; private Codex subscriptions route via gateway TrialKey.
  } else if (settings.modelAccess === "managed") {
    env.OPENROUTER_API_KEY = managedModelKey(base);
  } else {
    const credential = await credentials.find(orgId, settings.modelCredentialId ?? "");
    if (!credential || credential.auth !== "api-key")
      throw new Error("Model credential is unavailable.");
    const secret = (await credentials.secret(orgId, credential.id))?.value;
    if (!secret) throw new Error("Model credential is unavailable.");
    env[modelApiKeyVariable(credential.kind)] = secret;
  }
  return sandboxEnvironment(credentials, reference, env, base, managedHarbor);
}

/** Resolve only provider access for gateway-backed jobs. Never load the model key. */
export async function sandboxEnvironment(
  credentials: CredentialStore,
  reference: GenerationReference,
  env: NodeJS.ProcessEnv,
  base: NodeJS.ProcessEnv,
  managedHarbor: "modal" | "e2b",
) {
  const settings = reference.settings;
  const orgId = credentialOrg(reference);
  for (const key of WORKER_PROVIDER_CREDENTIALS) delete env[key];
  // Sandbox: the platform's managed E2B account, or one credential per role; the worker's own
  // Docker takes none.
  if (settings.sandbox === "managed") {
    const managed = managedSandboxCredentials(base);
    Object.assign(
      env,
      providerCredentialEnvironment("e2b", { value: managed.apiKey, domain: managed.domain }),
    );
    if (managedHarbor === "modal") Object.assign(env, managedModalEnvironment(base));
  } else
    for (const { role, id, kind } of sandboxCredentials(settings)) {
      const secret = await credentials.secret(orgId, id ?? "");
      if (!secret?.value) throw new Error(`${credentialLabels[kind]} credential is unavailable.`);
      Object.assign(env, providerCredentialEnvironment(kind, secret, role));
    }
  return env;
}
