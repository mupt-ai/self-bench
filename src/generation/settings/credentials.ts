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
  type GenerationRoute,
  type GenerationSettings,
} from "../../contracts/generation.js";
import type { CredentialStore } from "../../db/credentials.js";
import { type EncryptedRecordStore, orgRecords } from "../../db/encrypted-records.js";
import type { Vault } from "../../db/vault.js";
import { BadRequestError } from "../../lib/http-error.js";
import { gateways, modelApiKeyVariable } from "../../model-gateways/index.js";
import { piModelsFiles } from "../../model-gateways/pi-models.js";
import { DOCKER_SANDBOX_DISABLED, dockerSandboxAllowed } from "../../sandbox/local-docker.js";
import {
  providerCredentialEnvironment,
  WORKER_PROVIDER_CREDENTIALS,
} from "../../sandbox/provider-environment.js";
import type { SandboxRuntimeOwner } from "../../sandbox/runtime-image.js";
import {
  generationCredentialRuns,
  generationModel,
  generationModelRoute,
  managedModelPricing,
  managedRuns,
} from "./models.js";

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
function sandboxCredentials(settings: GenerationSettings): ProviderCredential[] {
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

export function generationRecordPath(runId: string) {
  if (!/^[a-z0-9][a-z0-9-]{2,62}$/.test(runId)) throw new Error("Invalid generation run ID");
  return `generations/${runId}`;
}

/** The submitter's GitHub token for this run; the hosted worker has no GH_TOKEN of its own. */
function generationGitHubTokenPath(runId: string) {
  return `${generationRecordPath(runId)}/github-token`;
}

/** Persist the run's configuration and GitHub token before any paid work starts. */
export async function saveGenerationRecords(
  records: EncryptedRecordStore,
  runId: string,
  reference: GenerationReference,
  /** None for a scenario, whose run never reads GitHub. */
  githubToken: string | undefined,
) {
  await records.write(generationRecordPath(runId), reference, 0);
  if (githubToken) await saveGenerationGitHubToken(records, runId, githubToken);
}

/** Persist the submitter's GitHub token for a run's worker; the hosted worker has none. */
export async function saveGenerationGitHubToken(
  records: EncryptedRecordStore,
  runId: string,
  githubToken: string,
) {
  await records.write(generationGitHubTokenPath(runId), { value: githubToken }, 0);
}

/** The submitter's saved GitHub token, when this run stored one. */
export async function readGenerationGitHubToken(
  records: EncryptedRecordStore,
  runId: string,
): Promise<string | undefined> {
  return (await records.read<{ value: string }>(generationGitHubTokenPath(runId)))?.value.value;
}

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
  credentials: CredentialStore,
  orgId: number,
  settings: GenerationSettings,
  offer: ManagedOffer,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (settings.modelAccess === "managed") {
    if (!offer.models)
      throw new BadRequestError("Managed models are not available on this deployment.");
  } else {
    const model = await credentials.find(orgId, settings.modelCredentialId ?? "");
    const usable =
      model &&
      (model.auth === "api-key"
        ? !["custom", "meta", "amazon-bedrock"].includes(model.kind)
        : model.auth === "dari-link" && model.kind === "dari-link");
    if (!usable)
      throw new BadRequestError(
        "Choose a model credential that can run both the author and verifier models.",
      );
  }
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

/**
 * Resolves both stages' models against the live catalog at submission, refusing a model it no
 * longer offers or the run's model access cannot run. The run keeps the result (its `routes`).
 */
export async function generationRoutes(
  credentials: CredentialStore,
  orgId: number,
  settings: GenerationSettings,
): Promise<NonNullable<GenerationReference["routes"]>> {
  const credential =
    settings.modelAccess === "managed"
      ? undefined
      : await credentials.find(orgId, settings.modelCredentialId ?? "");
  if (settings.modelAccess !== "managed" && !credential)
    throw new BadRequestError("Model credential is unavailable.");
  const route = (id: string): GenerationRoute => {
    const model = generationModel(id, credential);
    if (!model) throw new BadRequestError(`${id} is not an available model.`);
    if (!credential && !managedRuns(model))
      throw new BadRequestError(`${model.label} is not available with managed models.`);
    if (credential && !generationCredentialRuns(model, credential))
      throw new BadRequestError(
        "Choose a model credential that can run both the author and verifier models.",
      );
    const route = generationModelRoute(id, credential);
    const files = piModelsFiles(route.provider, route.model);
    const pricing = managedModelPricing(id);
    return {
      ...route,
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
  credentials: CredentialStore,
  reference: GenerationReference,
  stage: "author" | "verifier",
): Promise<GenerationRoute & { reasoningEffort: string }> {
  const settings = reference.settings;
  const resolved = reference.routes?.[stage];
  if (resolved) return { ...resolved, reasoningEffort: settings.reasoning };
  // Runs submitted before routes were frozen resolve against the live catalog.
  const model = stage === "verifier" ? settings.verifierModel : settings.authorModel;
  const credential =
    settings.modelAccess === "managed"
      ? undefined
      : await credentials.find(credentialOrg(reference), settings.modelCredentialId ?? "");
  if (settings.modelAccess !== "managed" && !credential)
    throw new Error("Model credential is unavailable.");
  return { ...generationModelRoute(model, credential), reasoningEffort: settings.reasoning };
}

/** Resolves this run's environment, including only the selected stage's model credential. */
export async function generationEnvironment(
  { records, credentials }: Pick<Vault, "records" | "credentials">,
  runId: string,
  reference: GenerationReference,
  base: NodeJS.ProcessEnv,
  /** Managed runs: the Harbor environment stamped on the run at creation. */
  managedHarbor: "modal" | "e2b" = managedHarborEnvironment(base),
): Promise<NodeJS.ProcessEnv> {
  const saved = await records.read<GenerationReference>(generationRecordPath(runId));
  if (!saved || !isDeepStrictEqual(saved.value, reference))
    throw new Error("Generation does not match its saved configuration.");
  const orgId = credentialOrg(reference);
  await checkGenerationCredentials(
    credentials,
    orgId,
    reference.settings,
    managedOffer(base),
    base,
  );
  const settings = reference.settings;
  const env: NodeJS.ProcessEnv = { ...base };
  delete env.OPENAI_API_KEY;
  delete env.ANTHROPIC_API_KEY;
  delete env.META_API_KEY;
  for (const { keyVariable } of Object.values(gateways)) delete env[keyVariable];
  // The platform OpenRouter key is not a run credential: managed runs re-inject it under
  // its sandbox name below, and credential runs must resolve their own subscription auth.
  delete env.SELFBENCH_MANAGED_OPENROUTER_API_KEY;
  const github = await readGenerationGitHubToken(records, runId);
  if (github) env.GH_TOKEN = github;
  // A worker's own provider credentials must never reach a generation sandbox.
  for (const key of WORKER_PROVIDER_CREDENTIALS) delete env[key];
  // Model credential: managed platform access, or one stored credential per stage.
  if (settings.modelAccess === "managed") {
    env.OPENROUTER_API_KEY = managedModelKey(base);
  } else {
    const credential = await credentials.find(orgId, settings.modelCredentialId ?? "");
    if (!credential) throw new Error("Model credential is unavailable.");
    if (credential.auth === "api-key") {
      const secret = (await credentials.secret(orgId, credential.id))?.value;
      if (!secret) throw new Error("Model credential is unavailable.");
      env[modelApiKeyVariable(credential.kind)] = secret;
    } else if (credential.auth !== "dari-link" || credential.kind !== "dari-link")
      throw new Error("Model credential is unavailable.");
    // A Dari connection's token is minted for each stage's model where the stage runs
    // (runtime.ts), since the grant's own tokens never enter a run's environment.
  }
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
