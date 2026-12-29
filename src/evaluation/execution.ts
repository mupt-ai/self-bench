import { isDeepStrictEqual } from "node:util";
import { managedModalEnvironment, managedSandboxCredentials } from "../contracts/config/managed.js";
import { LOCAL_DOCKER_SANDBOX } from "../contracts/config/providers.js";
import { sameScope, withBatchId } from "../contracts/evaluation-scope.js";
import { dariEndpoint, validateEndpoint } from "../db/credential-endpoints.js";
import type { CredentialInfo } from "../db/credentials.js";
import type { Vault } from "../db/vault.js";
import { modelApiKeyVariable } from "../gateway/registry.js";
import { accounts, embedded } from "../gateway/subscriptions/accounts.js";
import type { TrialJudge } from "../gateway/trial-key.js";
import { MANAGED_MODEL_CREDENTIAL } from "../gateway/trial-key.js";
import { dockerSandboxAllowed } from "../sandbox/local-docker.js";
import {
  providerCredentialEnvironment,
  workerDockerEnvironment,
} from "../sandbox/provider-environment.js";
import { SUBAGENT_NEEDS_GATEWAY, subagentRefusal } from "./subagents.js";
import { type TrialRoute, trialRoute } from "./trials/gateway.js";
import { judgeCredentialRefusal } from "./trials/judge.js";
import { refuseTrial } from "./trials/refusal.js";
import type { EvaluationInput, Harness } from "./types.js";

/** The organization whose credentials an evaluation uses. */
function evaluationCredentialOrg(
  input: Pick<EvaluationInput, "credentialOrgId" | "credentialOwnerId">,
): number | undefined {
  return input.credentialOrgId ?? input.credentialOwnerId;
}

/**
 * Resolves the batch's saved credentials into a clean Harbor process environment for one
 * harness's trial. A gateway route (an API key) leaves the secret in the vault: the gateway reads
 * it itself, so the worker puts a model credential in the environment only on a direct route, and none without a harness (building task images calls no model). A
 * judge's key stays in the vault too.
 */
export async function credentialExecution(
  workflowInput: EvaluationInput,
  home: string,
  env: NodeJS.ProcessEnv,
  vault: Pick<Vault, "credentials" | "batches" | "memberRecords" | "scopeOrg">,
  harness?: Harness,
) {
  const { credentials, batches } = vault;
  // Workflows started before batches were named carry the batch's id as `comparisonId`.
  const input = withBatchId(workflowInput);
  const orgId = evaluationCredentialOrg(input);
  if (!input.credentials || !orgId || !input.batchId)
    throw refuseTrial("Credential references missing");
  const batch = await batches.find(input.batchId);
  const saved =
    batch?.orgId === orgId && sameScope(batch.scope, input)
      ? batch.inputs.find((entry) => entry.id === input.id)
      : undefined;
  // A trial workflow carries only its own task (trialInput); the rest must match exactly.
  const reserved =
    saved && input.tasks.length === 1
      ? { ...saved, tasks: saved.tasks.filter((task) => isDeepStrictEqual(task, input.tasks[0])) }
      : saved;
  if (!reserved || !isDeepStrictEqual(reserved, input))
    throw refuseTrial("Execution does not match the reserved batch");
  const managedModel = input.credentials.modelCredentialId === MANAGED_MODEL_CREDENTIAL;
  const managedSandbox = input.credentials.sandboxCredentialId === "managed-sandbox";
  // The worker's own Docker daemon, which the worker must allow as well as the API that saved it.
  const localDocker = input.credentials.sandboxCredentialId === LOCAL_DOCKER_SANDBOX;
  if (localDocker && (input.sandbox !== "docker" || !dockerSandboxAllowed(env)))
    throw refuseTrial("Docker sandboxes are not enabled on this worker");
  // Grading and building images (no harness) call no model, so a private model account that
  // is gone or has changed does not stop them.
  const privateOwner = harness === undefined ? undefined : input.credentials.subscriptionUserId;
  let account: CredentialInfo | undefined;
  if (privateOwner !== undefined) {
    const unavailable = () => refuseTrial("Private subscription unavailable");
    if (
      !embedded(env) ||
      !vault.memberRecords ||
      input.credentials.provider !== "dari-link" ||
      input.subagent ||
      input.condition?.contract ||
      (await vault.scopeOrg?.(input)) !== orgId
    )
      throw unavailable();
    const rows = await accounts(vault, { orgId, userId: privateOwner })
      .list()
      .catch(() => {
        throw unavailable();
      });
    account = rows.find((row) => row.id === input.credentials?.modelCredentialId);
    const model = account?.linkModels?.models.find((m) => `dari-link/${m.id}` === input.modelName);
    if (
      !account ||
      input.credentials.auth !== account.auth ||
      !model?.only ||
      input.harnesses.length !== 1 ||
      input.harnesses[0] !== model.only ||
      (harness && harness !== model.only)
    )
      throw unavailable();
  }
  const info =
    account ??
    (harness === undefined
      ? undefined
      : managedModel
        ? { id: MANAGED_MODEL_CREDENTIAL, kind: "openrouter" as const, auth: "api-key" as const }
        : await credentials.find(orgId, input.credentials.modelCredentialId));
  const sandbox =
    managedSandbox || localDocker
      ? { id: input.credentials.sandboxCredentialId, kind: input.sandbox }
      : await credentials.find(orgId, input.credentials.sandboxCredentialId);
  if (
    !sandbox ||
    sandbox.kind !== input.sandbox ||
    (harness !== undefined && (!info || info.kind !== input.credentials.provider)) ||
    // Only an API key runs for a workspace: a retired sign-in or Dari connection never does.
    (info && !account && info.auth !== "api-key")
  )
    throw refuseTrial("Credential unavailable");
  const route = harness ? trialRoute(input, harness) : undefined;
  const subagent =
    harness && input.subagent
      ? await subagentCredential(input, input.subagent, orgId, credentials, route)
      : undefined;
  // On the gateway route the gateway reads the API key itself (or the platform's, when managed).
  const modelSecret =
    route === "direct" && info ? (await credentials.secret(orgId, info.id))?.value : undefined;
  const managedE2B =
    managedSandbox && input.sandbox === "e2b" ? managedSandboxCredentials(env) : undefined;
  const managedModal =
    managedSandbox && input.sandbox === "modal" ? managedModalEnvironment(env) : undefined;
  const sandboxSecret = localDocker
    ? { value: "" }
    : managedE2B
      ? { value: managedE2B.apiKey }
      : managedModal
        ? { value: managedModal.MODAL_TOKEN_SECRET, tokenId: managedModal.MODAL_TOKEN_ID }
        : await credentials.secret(orgId, sandbox.id);
  if ((route === "direct" && !modelSecret) || !sandboxSecret)
    throw refuseTrial("Credential unavailable");
  const child: NodeJS.ProcessEnv = {
    PATH: env.PATH,
    HOME: home,
    TMPDIR: home,
    LANG: "C.UTF-8",
    PYTHONUNBUFFERED: "1",
  };
  const secrets = [modelSecret ?? "", sandboxSecret.value, sandboxSecret.tokenId ?? ""].filter(
    Boolean,
  );
  if (modelSecret && info) {
    // A direct API key: Dari's router (or a custom endpoint serving it), or Muse Code's Meta key.
    child[modelApiKeyVariable(info.kind)] = modelSecret;
    const endpoint = "endpoint" in info ? info.endpoint : undefined;
    if (info.kind === "dari") child.OPENAI_BASE_URL = dariEndpoint(endpoint);
    if (info.kind === "custom") child.OPENAI_BASE_URL = validateEndpoint(endpoint ?? "", env);
  }
  Object.assign(
    child,
    localDocker
      ? workerDockerEnvironment(env)
      : providerCredentialEnvironment(input.sandbox, {
          ...sandboxSecret,
          domain: managedE2B?.domain,
        }),
    managedModal ? { MODAL_ENVIRONMENT: managedModal.MODAL_ENVIRONMENT } : {},
  );
  const judgeInfo = await trialJudge(input, orgId, vault, env);
  return {
    privateOwner,
    profile: { model: input.modelName },
    child,
    secrets,
    auth: info?.auth ?? input.credentials.auth ?? "api-key",
    ...(subagent ? { subagentAuth: subagent.auth } : {}),
    route,
    // A custom endpoint's address says which provider in Pi's registry it is (endpointPicksEffort).
    credential: {
      orgId,
      id: info?.id ?? input.credentials.modelCredentialId,
      endpoint:
        info?.kind === "custom" ? ("endpoint" in info ? info.endpoint : undefined) : undefined,
    },
    sandboxLimits: "resourceLimits" in sandbox ? sandbox.resourceLimits : undefined,
    judge: judgeInfo?.judge,
    judgeCredential: judgeInfo?.credential,
    /** The member whose private subscription judges; the judge's key is bound to a grading attempt. */
    judgeOwner: judgeInfo?.owner,
  };
}

/**
 * The credential a run's subagent model is served on, checked as the batch checked it when
 * it was saved: the trial must reach its models through the gateway, which alone can serve and
 * price a second one, on credentials that serve each by name.
 */
async function subagentCredential(
  input: EvaluationInput,
  subagent: NonNullable<EvaluationInput["subagent"]>,
  orgId: number,
  credentials: Vault["credentials"],
  route: TrialRoute | undefined,
) {
  const info =
    subagent.credentialId === MANAGED_MODEL_CREDENTIAL
      ? { id: MANAGED_MODEL_CREDENTIAL, kind: "openrouter" as const, auth: "api-key" as const }
      : await credentials.find(orgId, subagent.credentialId);
  if (!info || !subagent.model.startsWith(`${info.kind}/`))
    throw refuseTrial("Subagent model credential unavailable");
  const refusal =
    subagentRefusal(input.harnesses, input.credentials?.provider ?? "", info.kind) ??
    (route === "direct" ? SUBAGENT_NEEDS_GATEWAY : undefined);
  if (refusal) throw refuseTrial(refusal);
  return info;
}

/**
 * The credential a benchmark's LLM judge calls with through the gateway, if it has one: a saved
 * API key, or the owner's private Codex subscription, checked as the batch checked it (the same
 * owner, an embedded deployment, an account still connected that serves OpenAI).
 */
async function trialJudge(
  input: EvaluationInput,
  orgId: number,
  vault: Pick<Vault, "credentials" | "memberRecords" | "scopeOrg">,
  env: NodeJS.ProcessEnv,
): Promise<{ judge: TrialJudge; credential: CredentialInfo; owner?: number } | undefined> {
  const id = input.credentials?.judgeCredentialId;
  if (!id) return undefined;
  const owner = input.credentials?.judgeSubscriptionUserId;
  if (owner !== undefined) {
    const unavailable = () => refuseTrial("Private judge subscription unavailable");
    if (!embedded(env) || !vault.memberRecords || (await vault.scopeOrg?.(input)) !== orgId)
      throw unavailable();
    const rows = await accounts(vault, { orgId, userId: owner })
      .list()
      .catch(() => {
        throw unavailable();
      });
    const account = rows.find((row) => row.id === id);
    if (!account || judgeCredentialRefusal(account)) throw unavailable();
    return { judge: { credentialId: account.id, provider: "openai" }, credential: account, owner };
  }
  const info = await vault.credentials.find(orgId, id);
  if (!info || judgeCredentialRefusal(info)) throw refuseTrial("Judge credential unavailable");
  return { judge: { credentialId: info.id, provider: info.kind }, credential: info };
}
