import { randomUUID } from "node:crypto";
import type { ArtifactStore } from "../../artifacts/index.js";
import { conditionRunsOn } from "../../contracts/conditions.js";
import type { ManagedOffer } from "../../contracts/config/managed.js";
import { sameScope } from "../../contracts/evaluation-scope.js";
import { dariRouterId } from "../../db/credential-endpoints.js";
import type { CredentialInfo } from "../../db/credentials.js";
import type { RunBatchRecord } from "../../db/run-batches.js";
import type { Vault } from "../../db/vault.js";
import { type CatalogModel, evaluationCatalog } from "../../gateway/catalog.js";
import { credentialRoute, linkedOnly } from "../../gateway/link-routes.js";
import { defaultThinking, routeSupportsHarness, thinkingOptions } from "../../gateway/routing.js";
import { BadRequestError } from "../../lib/http-error.js";
import { conditionRefusal } from "../conditions.js";
import { assertTasksFitSandbox } from "../resource-check.js";
import { listRuns } from "../run-list.js";
import { live } from "../store.js";
import { SUBAGENT_NEEDS_GATEWAY } from "../subagents.js";
import { trialRoute } from "../trials/gateway.js";
import { splitCredentialLimits } from "../trials/input.js";
import type { EvaluationInput } from "../types.js";
import { NOTHING_TO_RUN, rowConditions, type runBatchConditions } from "./conditions.js";
import {
  completedConfigurationTasks,
  conditionSubagent,
  configurationIdentity,
  configurationTaskKey,
  selectedSubagent,
} from "./configurations.js";
import type { RunBatchSelection } from "./create.js";
import type { RunBatchOwner } from "./private.js";
import { batchSandbox } from "./sandbox.js";
import { taskMinutes } from "./task-minutes.js";

export type { RunBatchOwner } from "./private.js";
/**
 * Saves a batch of `selection`'s models over the tasks `freeze` returns, which it calls only
 * once the selection's sandbox checks out. `judge` picks the credential an LLM judge in those
 * tasks calls with, from the org's. A retried request (the same ID and selection) returns the saved
 * batch; the same ID for anything else is refused.
 */
export async function saveRunBatch(
  { credentials, batches }: Pick<Vault, "credentials" | "batches">,
  store: ArtifactStore,
  managed: ManagedOffer,
  owner: RunBatchOwner,
  selection: RunBatchSelection,
  signature: string,
  freeze: () => Promise<EvaluationInput["tasks"]>,
  environment: NodeJS.ProcessEnv,
  judge?: (
    tasks: EvaluationInput["tasks"],
    saved: ReadonlyMap<string, CredentialInfo>,
  ) => string | undefined,
  /** The workspace's saved harnesses and the scope's environments, for the pairs that name one. */
  known: Parameters<typeof runBatchConditions>[2] = {},
): Promise<RunBatchRecord> {
  const owned = (record: RunBatchRecord) => {
    if (
      record.orgId !== owner.orgId ||
      !sameScope(record.scope, owner.scope) ||
      record.signature !== signature
    )
      throw new BadRequestError("Batch ID belongs to a different selection");
    return record;
  };
  const previous = await batches.find(selection.id);
  if (previous) return owned(previous);
  const completed = selection.skipCompleted
    ? completedConfigurationTasks(
        (
          await Promise.all(
            [owner.scope, ...(owner.sources ?? [])].map(async (scope) =>
              ((await listRuns(store, scope)).runs ?? []).filter(live),
            ),
          )
        ).flat(),
      )
    : new Set<string>();
  if ((await batches.countForOrg(owner.orgId)) >= 500)
    throw new BadRequestError("Batch retention limit reached; contact an operator");
  const saved = new Map(
    (await credentials.list(owner.orgId)).map((credential) => [credential.id, credential]),
  );
  const sandbox = batchSandbox(selection, saved, environment);
  if (
    selection.baseline === false &&
    !selection.conditions?.length &&
    !selection.harnesses?.length &&
    !selection.environments?.length &&
    selection.models.every((model) => model.harness === undefined)
  )
    throw new BadRequestError(NOTHING_TO_RUN);
  const frozen = await freeze();
  const byRow = await rowConditions(selection, frozen, known);
  const resourceWarnings = assertTasksFitSandbox(frozen, sandbox);
  // The owner's private accounts can judge as well as run, so they are known before the judge is.
  for (const account of owner.privateModels?.accounts ?? []) saved.set(account.id, account);
  const judgeCredentialId = judge?.(frozen, saved);
  const privateJudge = !!judgeCredentialId && !!saved.get(judgeCredentialId)?.subscription;
  const seen = new Set<string>();
  const createdAt = new Date().toISOString();
  const catalogModels = evaluationCatalog();
  const selections = selection.models.map(async (selected): Promise<EvaluationInput[]> => {
    const model: CatalogModel | undefined =
      selected.catalogId === "custom" && selected.customModel
        ? {
            id: "custom",
            label: "Custom model",
            source: "",
            provider: "custom",
            model: selected.customModel,
            harnesses: ["pi"],
          }
        : (catalogModels.find((entry) => entry.id === selected.catalogId) ??
          linkedOnly(selected.catalogId, saved.get(selected.credentialId)));
    if (!model || (selected.catalogId !== "custom" && selected.customModel))
      throw new BadRequestError("Unknown model");
    const managedModel = selected.credentialId === "managed-model";
    const credential = managedModel
      ? { id: "managed-model", kind: "openrouter" as const, auth: "api-key" as const }
      : saved.get(selected.credentialId);
    const route = credential ? credentialRoute(model, credential) : undefined;
    if (managedModel && !managed.models)
      throw new BadRequestError("Managed models are not available on this deployment.");
    if (!credential || !route)
      throw new BadRequestError("Select your matching provider credential");
    const conditions = byRow.get(selected.harness) ?? [];
    const contracts = new Map(
      conditions.flatMap(({ condition }) =>
        condition?.contract ? [[condition.contract.name, condition.contract] as const] : [],
      ),
    );
    if (
      selected.harnesses.some(
        (harness) => !routeSupportsHarness(route, harness, contracts.get(harness)),
      ) ||
      new Set(selected.harnesses).size !== selected.harnesses.length
    )
      throw new BadRequestError("Unsupported or repeated harness");
    const serving = { catalogModels, saved, managed: managed.models };
    const subagent = selected.subagent
      ? selectedSubagent(selected.subagent, selected.harnesses, model, route.provider, serving)
      : undefined;
    const levels = thinkingOptions(route, selected.harnesses);
    const thinking = selected.thinking ?? defaultThinking(levels);
    if (!levels.includes(thinking))
      throw new BadRequestError("Unsupported thinking level for this model and harness");
    const modelIdentity = selected.catalogId === "custom" ? route.model : model.id;
    // Each Dari router is a setting of its own, named for the credential that names it.
    const routerId =
      route.provider === "dari" && !managedModel
        ? dariRouterId(saved.get(credential.id)?.endpoint)
        : undefined;
    const router = routerId
      ? { id: routerId, name: saved.get(credential.id)?.name ?? routerId }
      : undefined;
    for (const harness of selected.harnesses) {
      // The same model on a harness as it is and on a saved harness are two rows, not one twice.
      const pair = configurationIdentity(modelIdentity, thinking, harness, {
        subagent,
        router,
        ...(selected.harness !== undefined ? { condition: `saved:${selected.harness}` } : {}),
      });
      if (seen.has(pair))
        throw new BadRequestError("Select each model, harness, and thinking configuration once");
      seen.add(pair);
      for (const { condition } of conditions) {
        if (!conditionRunsOn(condition, harness)) continue;
        const refusal = condition && conditionRefusal(condition, harness);
        if (refusal) throw new BadRequestError(refusal);
      }
    }
    const modelName = `${route.provider === "custom" ? "openai" : route.provider}/${route.model}`;
    const personal = saved.get(credential.id)?.subscription;
    if (
      personal &&
      (selected.subagent ||
        conditions.some((c) => c.condition?.contract || c.condition?.subagent) ||
        !owner.privateModels)
    )
      throw new BadRequestError("Subscriptions require the built-in agent without a subagent.");
    const runCredentials = {
      ...(personal && owner.privateModels
        ? { subscriptionUserId: owner.privateModels.userId }
        : {}),
      modelCredentialId: credential.id,
      sandboxCredentialId: sandbox.id,
      provider: route.provider,
      auth: credential.auth,
      ...(judgeCredentialId ? { judgeCredentialId } : {}),
      ...(privateJudge && owner.privateModels
        ? { judgeSubscriptionUserId: owner.privateModels.userId }
        : {}),
    };
    const groups = conditions.flatMap(({ condition, tasks, subagentCredentialId }) => {
      const harnesses = selected.harnesses.filter((harness) => conditionRunsOn(condition, harness));
      // A condition's subagent model takes the row's place; a row on that model already runs it.
      const named = condition?.subagent;
      if (!harnesses.length || named?.catalogId === model.id) return [];
      const delegated = named
        ? conditionSubagent(
            { ...named, credentialId: subagentCredentialId },
            { name: condition.name, harnesses, model, provider: route.provider },
            serving,
          )
        : subagent;
      // Only the gateway can serve and price a second model: a direct trial reaches one endpoint.
      if (
        delegated &&
        harnesses.some(
          (harness) =>
            trialRoute({ modelName, credentials: runCredentials }, harness) !== "gateway",
        )
      )
        throw new BadRequestError(SUBAGENT_NEEDS_GATEWAY);
      return selection.skipCompleted
        ? harnesses.map((harness) => ({
            condition,
            subagent: delegated,
            harnesses: [harness],
            tasks: tasks.filter(
              (task) =>
                !completed.has(
                  configurationTaskKey(
                    configurationIdentity(modelIdentity, thinking, harness, {
                      condition: condition?.id,
                      subagent: delegated,
                      router,
                    }),
                    task.runId,
                    task.taskId,
                  ),
                ),
            ),
          }))
        : [{ condition, subagent: delegated, harnesses, tasks }];
    });
    const { pricing } = route;
    return groups
      .filter((group) => group.tasks.length > 0 && group.harnesses.length > 0)
      .map(
        (group): EvaluationInput => ({
          id: randomUUID(),
          ...owner.scope,
          ...(group.condition ? { condition: group.condition } : {}),
          model: model.id,
          modelName,
          // A Dari connection's route is no name for people; its name for the model is.
          ...(route.provider === "dari-link" ? { modelLabel: model.label } : {}),
          thinking,
          ...(group.subagent ? { subagent: group.subagent } : {}),
          ...(router ? { router } : {}),
          harnesses: group.harnesses,
          sandbox: selection.sandbox === "managed" ? "modal" : selection.sandbox,
          tasks: group.tasks,
          ...(owner.agentMinutes !== undefined ? { agentMinutes: owner.agentMinutes } : {}),
          ...(owner.gradingHosts?.length ? { gradingHosts: [...owner.gradingHosts] } : {}),
          ...taskMinutes(group.tasks),
          ...(selection.maxTrialCostUsd !== undefined
            ? { maxTrialCostUsd: selection.maxTrialCostUsd }
            : {}),
          ...(selection.maxRunCostUsd !== undefined
            ? { maxRunCostUsd: selection.maxRunCostUsd }
            : {}),
          tenant: owner.tenant,
          startedBy: owner.login,
          createdAt,
          ...(pricing ? { pricing } : {}),
          // Private imports never opt into automatic explanations, even on managed access.
          ...(!personal &&
          !privateJudge &&
          (owner.privateRepo === false || (managedModel && owner.scope.benchmarkId === undefined))
            ? { explainFailures: true }
            : {}),
          credentialOrgId: owner.orgId,
          batchId: selection.id,
          credentials: runCredentials,
        }),
      );
  });
  const inputs = (await Promise.all(selections)).flat();
  if (inputs.length === 0)
    throw new BadRequestError(
      "Every selected configuration and task already has a completed result.",
    );
  splitCredentialLimits(inputs, (id) => saved.get(id)?.maxSandboxes);
  return owned(
    await batches.insert({
      id: selection.id,
      orgId: owner.orgId,
      scope: owner.scope,
      createdAt,
      signature,
      inputs: resourceWarnings.length
        ? inputs.map((input) => ({ ...input, resourceWarnings }))
        : inputs,
    }),
  );
}
