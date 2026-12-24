import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ArtifactStore } from "../../artifacts/index.js";
import { trialTimeouts } from "../../contracts/agent-limit.js";
import { type GatewayConnection, gatewayConnection } from "../../gateway/connection.js";
import { DARI_LINK_JUDGE } from "../../gateway/dari-link/judge.js";
import { dariLinkConnection, dariRefusal } from "../../gateway/dari-link/link.js";
import { hostVariables } from "../../harnesses/harbor/host-variables.js";
import { startFromTaskImages } from "../../harnesses/harbor/registry-pull.js";
import {
  prepareHarborRun,
  publicAgentNetwork,
  readTaskConfig,
  refuseWithoutRetry,
} from "../../harnesses/harbor/task-safety.js";
import type { runCommand } from "../../lib/process.js";
import { checkResources, requestedResources } from "../../sandbox/resources.js";
import { credentialExecution } from "../execution.js";
import { unpackTrialTask } from "../task-bundle.js";
import type { EvaluationInput, EvaluationRun, EvaluationTrial } from "../types.js";
import {
  allowedHosts,
  customEndpointApi,
  endpointPicksEffort,
  gatewayModelId,
  gatewayTrial,
  gatewayTrialTag,
  pinnedThinking,
  subagentKey,
  webToolsAllowed,
} from "./gateway.js";
import { judgeCompatibilityRefusal, judgeEnvironment, judgeTrial } from "./judge.js";
import { judgeAccess } from "./judge-grant.js";
import { refuseTrial } from "./refusal.js";
import type { RunnerOptions } from "./runner.js";

/**
 * Readies a claimed trial for its solver under `root`: its credentials, a supported Harbor, its
 * checked task, and the connection its harness reaches the model through (the gateway, for an API
 * key). Nothing here spends model money. Secrets are added to `secrets` as they are resolved, so
 * any later error can be redacted. `setupSignal` stops the setup; the returned guard, which Harbor
 * runs under, follows only `signal`.
 */
export async function setUpTrial(
  store: ArtifactStore,
  input: EvaluationInput,
  run: EvaluationRun,
  trial: EvaluationTrial,
  index: number,
  root: string,
  secrets: string[],
  options: RunnerOptions & {
    claimId: string;
    command: typeof runCommand;
    env: NodeJS.ProcessEnv;
    setupSignal?: AbortSignal;
  },
) {
  const home = join(root, "home");
  await mkdir(home, { mode: 0o700 });
  if (!options.vault) throw refuseTrial("Credential storage unavailable on the worker");
  const execution = await credentialExecution(
    input,
    home,
    options.env,
    options.vault,
    trial.harness,
  );
  secrets.push(...execution.secrets);
  const child = execution.child;
  options.setupSignal?.throwIfAborted();
  const task = input.tasks.find(
    (candidate) => candidate.runId === trial.runId && candidate.taskId === trial.taskId,
  );
  if (!task) throw refuseTrial("Evaluation task snapshot is missing");
  const trialRoot = join(root, "trial");
  await mkdir(trialRoot);
  const taskPath = await unpackTrialTask(store, task, run.sandbox, trialRoot, {
    ...(options.snapshotLink ? { snapshotLink: options.snapshotLink } : {}),
    ...(options.setupSignal ? { signal: options.setupSignal } : {}),
  });
  // A task asking for more than one of the account's sandboxes may use fails here, before any
  // image build or agent spends, rather than partway through.
  const taskConfig = await readTaskConfig(taskPath).catch(refuseWithoutRetry);
  const fit = checkResources(requestedResources(taskConfig), execution.sandboxLimits, run.sandbox);
  if (fit.errors.length)
    throw refuseTrial(`This task ${fit.errors.join(", ")} (the sandbox credential's limits)`);
  // The trial reaches its model through the gateway, under a key that pins the model, unless its
  // route is direct. A judge calls the gateway under its own key, which names only its credential:
  // a key never serves both the model under test and the judge, so the two are never confused.
  const gatewayed = execution.route === "gateway";
  const gatewayAt = () => {
    if (!options.gateway) throw refuseTrial("The model gateway is not configured on this worker");
    return options.gateway;
  };
  const tags = { run: run.id, trial: gatewayTrialTag(run, index), harness: trial.harness };
  let connection: GatewayConnection | undefined;
  if (gatewayed && execution.auth === "dari-link") {
    // On the user's own plans through Dari: the trial calls Dari itself, on a child token minted
    // for it (gateway/dari-link/link.ts).
    const grants = gatewayAt().dariLink;
    if (!grants) throw refuseTrial("Dari Link is not configured on this worker");
    const thinking = pinnedThinking(trial.harness, input.thinking);
    connection = await dariLinkConnection(grants, {
      orgId: execution.credential.orgId,
      credentialId: execution.credential.id,
      model: gatewayModelId(input),
      ...(thinking ? { thinking } : {}),
      tags,
    }).catch((error: unknown) => {
      // Dari's refusal is final; Dari being unreachable is retried.
      const refusal = dariRefusal(error);
      throw refusal ? refuseTrial(refusal) : error;
    });
    secrets.push(connection.key);
  } else if (gatewayed) {
    const at = gatewayAt();
    const thinking = pinnedThinking(trial.harness, input.thinking);
    const spendCap =
      input.maxTrialCostUsd !== undefined || input.maxRunCostUsd !== undefined
        ? {
            ...(input.maxTrialCostUsd !== undefined ? { trialUsd: input.maxTrialCostUsd } : {}),
            ...(input.maxRunCostUsd !== undefined ? { runUsd: input.maxRunCostUsd } : {}),
          }
        : undefined;
    connection = gatewayConnection(at.api.url, at.api.secret, {
      orgId: execution.credential.orgId,
      credentialId: execution.credential.id,
      model: gatewayModelId(input),
      ...(execution.privateOwner
        ? { subscription: { userId: execution.privateOwner, claim: options.claimId, index } }
        : {}),
      ...(input.subagent ? { subagent: subagentKey(input.subagent) } : {}),
      ...(thinking ? { thinking } : {}),
      // A custom endpoint is called in the harness's own protocol (or the BYO contract's).
      ...customEndpointApi(input, trial.harness, run.condition?.contract),
      ...(endpointPicksEffort(input, trial.harness, execution.credential.endpoint)
        ? { endpointEffort: true as const }
        : {}),
      ...(webToolsAllowed(
        run.condition,
        trial.harness,
        !!task.registry && publicAgentNetwork(taskConfig),
      )
        ? { webTools: true as const }
        : {}),
      ...(spendCap ? { spendCap } : {}),
      tags,
    });
    secrets.push(connection.key);
  }
  const judging = judgeAccess(execution, store, input, run, index, options.claimId);
  const judgeConnection = judging.judge
    ? gatewayConnection(gatewayAt().api.url, gatewayAt().api.secret, {
        orgId: execution.credential.orgId,
        judge: judging.judge,
        tags,
      })
    : undefined;
  if (judgeConnection) secrets.push(judgeConnection.key);
  const contract = run.condition?.contract;
  const stagedContract = contract
    ? await (async () => {
        const path = join(trialRoot, "agent-contract.json");
        await writeFile(path, JSON.stringify(contract), { mode: 0o600 });
        return { spec: contract, path };
      })()
    : undefined;
  const gateway = gatewayTrial(
    input,
    trial.harness,
    execution.profile.model,
    child,
    connection,
    stagedContract,
  );
  const extraAllowedHosts = allowedHosts(gateway, judgeConnection);
  const prepared = await prepareHarborRun(
    taskPath,
    trialRoot,
    gateway.child,
    options.signal,
    trialTimeouts(run.agentMinutes).agentSeconds,
    // A registry task runs exactly as published, with its own limits.
    { published: !!task.registry, gradingHosts: input.gradingHosts },
  ).catch(refuseWithoutRetry);
  // A registry task's env tables read their host variables from the judge credential alone.
  const judgeConfig = task.registry ? await readTaskConfig(taskPath) : undefined;
  if (judgeConfig && execution.judgeCredential) {
    const incompatible = judgeCompatibilityRefusal(execution.judgeCredential, {
      config: judgeConfig,
    });
    if (incompatible) throw refuseTrial(incompatible);
  }
  const judged = judgeConfig
    ? judgeTrial(
        hostVariables(judgeConfig),
        prepared.env,
        judgeConnection ? judgeEnvironment(judgeConnection) : {},
      )
    : { child: prepared.env, verifierEnv: [] };
  if ("refusal" in judged) throw refuseTrial(judged.refusal);
  // Every provider starts from the images the task's checks ran on, when it has them.
  const pull = await startFromTaskImages(taskPath, task.images, run.sandbox, {
    env: options.env,
    ...(options.snapshotLink ? { callback: options.snapshotLink } : {}),
    ...(options.setupSignal ? { signal: options.setupSignal } : {}),
  });
  if (pull.SELFBENCH_REGISTRY_PASSWORD) secrets.push(pull.SELFBENCH_REGISTRY_PASSWORD);
  return {
    taskPath,
    jobs: join(trialRoot, "jobs"),
    ...gateway,
    extraAllowedHosts,
    modelAuth: execution.auth,
    ...(execution.subagentAuth ? { subagentAuth: execution.subagentAuth } : {}),
    // A gateway trial's cost is what the gateway recorded for its calls (runner.ts).
    ...(gatewayed ? { gatewayOrgId: execution.credential.orgId } : {}),
    // A judge on a Dari connection called Dari through the gateway: Dari reports its usage.
    ...(execution.judge?.provider === DARI_LINK_JUDGE
      ? {
          dariJudge: {
            orgId: execution.credential.orgId,
            credentialId: execution.judge.credentialId,
          },
        }
      : {}),
    child: {
      ...judged.child,
      ...pull,
      // Its evaluation built the task's E2B templates first (prepareTaskImages); one that failed
      // fails the trial rather than being built again by each of the task's trials at once.
      ...(run.sandbox === "e2b" ? { SELFBENCH_E2B_TEMPLATES_PREPARED: "1" } : {}),
    },
    verifierEnv: judged.verifierEnv,
    ...(judging.window ? { judgeWindow: judging.window } : {}),
    guard: prepared.guard,
  };
}
