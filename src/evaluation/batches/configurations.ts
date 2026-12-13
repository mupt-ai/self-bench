import type { SubagentThinking } from "../../contracts/conditions.js";
import type { CredentialInfo } from "../../db/credentials.js";
import type { CatalogModel } from "../../gateway/catalog.js";
import { defaultThinking, type Harness, routeFor } from "../../gateway/routing.js";
import { BadRequestError } from "../../lib/http-error.js";
import { routerPart, subagentPart } from "../setting.js";
import { subagentCredentials, subagentRefusal, subagentThinkingLevels } from "../subagents.js";
import type { EvaluationRun, SubagentModel } from "../types.js";
import type { RunBatchSelection } from "./create.js";

/**
 * A configuration: model, thinking, harness, the run condition it ran under, if any, and the
 * subagent model, if it set one, by its catalog id, as a setting names it (setting.ts).
 */
export function configurationIdentity(
  model: string,
  thinking: string | undefined,
  harness: string,
  under: {
    condition?: string | undefined;
    subagent?: Pick<SubagentModel, "catalogId"> | undefined;
    router?: { readonly id: string } | undefined;
  },
) {
  return JSON.stringify([
    model,
    thinking ?? "default",
    harness,
    ...(under.condition ? [under.condition] : []),
    ...(under.subagent ? [subagentPart(under.subagent)] : []),
    ...(under.router ? [routerPart(under.router)] : []),
  ]);
}

export function configurationTaskKey(configuration: string, runId: string, taskId: string) {
  return JSON.stringify([configuration, runId, taskId]);
}

export function completedConfigurationTasks(runs: EvaluationRun[]) {
  const completed = new Set<string>();
  for (const run of runs) {
    for (const trial of run.trials) {
      if (trial.status === "completed")
        completed.add(
          configurationTaskKey(
            configurationIdentity(
              run.model === "custom" ? run.modelName.replace(/^[^/]+\//, "") : run.model,
              run.thinking,
              trial.harness,
              {
                condition: run.condition?.id,
                subagent: run.subagent,
                router: run.credentials?.provider === "dari" ? run.router : undefined,
              },
            ),
            trial.runId,
            trial.taskId,
          ),
        );
    }
  }
  return completed;
}

/** SelfBench's own OpenRouter key, where the deployment manages models. */
const MANAGED_CREDENTIAL = {
  id: "managed-model",
  kind: "openrouter" as const,
  auth: "api-key" as const,
};

/**
 * The subagent model a selection names, frozen for its runs: a catalog model other than the
 * run's own, on a saved credential (or the managed one) that serves it by name on every selected
 * harness, at the thinking level it picks or else the model's default. Throws why it cannot be
 * one (subagentRefusal).
 */
export function selectedSubagent(
  selected: NonNullable<RunBatchSelection["models"][number]["subagent"]> & {
    thinking?: SubagentThinking | undefined;
  },
  harnesses: readonly Harness[],
  model: Pick<CatalogModel, "id">,
  /** The kind of the credential serving the run's own model. */
  provider: string,
  known: {
    catalogModels: readonly CatalogModel[];
    saved: ReadonlyMap<string, CredentialInfo>;
    /** Whether this deployment offers managed models. */
    managed: boolean;
  },
): SubagentModel {
  const subagent = known.catalogModels.find((entry) => entry.id === selected.catalogId);
  const managed = selected.credentialId === "managed-model";
  if (managed && !known.managed)
    throw new BadRequestError("Managed models are not available on this deployment.");
  const credential = managed ? MANAGED_CREDENTIAL : known.saved.get(selected.credentialId);
  const route = subagent && credential && routeFor(subagent, credential.kind);
  if (!subagent || !credential || !route)
    throw new BadRequestError("Select a subagent model and its matching provider credential");
  const refusal = subagentRefusal(harnesses, provider, route.provider);
  if (refusal) throw new BadRequestError(refusal);
  if (harnesses.some((harness) => !route.harnesses.includes(harness)))
    throw new BadRequestError(
      "The subagent model's credential does not run every selected harness",
    );
  if (subagent.id === model.id)
    throw new BadRequestError(
      "The subagent model is the run's own model; leave it out to use that",
    );
  const offered = subagentThinkingLevels(subagent, route.provider);
  if (selected.thinking && !offered.includes(selected.thinking))
    throw new BadRequestError(
      offered.length
        ? `${subagent.label} has no ${selected.thinking} thinking level on this credential: it offers ${offered.join(", ")}`
        : `${subagent.label} takes no thinking level on this credential`,
    );
  // The harness asks its subagents' model for the level it runs its own model at, which the
  // subagent model may lack, so the gateway serves it at the level picked for it, or else the
  // level a row of it runs at by default.
  const thinking =
    selected.thinking ?? defaultThinking(route.thinking?.length ? route.thinking : ["default"]);
  return {
    catalogId: subagent.id,
    model: `${route.provider}/${route.model}`,
    label: subagent.label,
    credentialId: credential.id,
    ...(thinking === "default" ? {} : { thinking }),
  };
}

/**
 * The subagent model a condition's runs of one row use, with its delegation prompt and the
 * thinking level it picked: on the credential the batch picked for it, or else the first of
 * the workspace's (then the managed one) that can serve it so beside this row. Throws why none can.
 */
export function conditionSubagent(
  picked: {
    catalogId: string;
    prompt: string;
    thinking?: SubagentThinking | undefined;
    credentialId?: string | undefined;
  },
  row: {
    /** The condition's name, for the refusal. */
    name: string;
    harnesses: readonly Harness[];
    model: Pick<CatalogModel, "id">;
    provider: string;
  },
  known: Parameters<typeof selectedSubagent>[4],
): SubagentModel {
  const subagent = known.catalogModels.find((entry) => entry.id === picked.catalogId);
  if (!subagent)
    throw new BadRequestError(`${row.name}: unknown subagent model ${picked.catalogId}`);
  const candidates = picked.credentialId
    ? [picked.credentialId]
    : subagentCredentials(
        subagent,
        row.harnesses,
        [...known.saved.values(), ...(known.managed ? [MANAGED_CREDENTIAL] : [])],
        picked.thinking,
      ).map(({ id }) => id);
  let refusal: unknown;
  for (const credentialId of candidates) {
    try {
      return {
        ...selectedSubagent(
          { catalogId: picked.catalogId, credentialId, thinking: picked.thinking },
          row.harnesses,
          row.model,
          row.provider,
          known,
        ),
        prompt: picked.prompt,
      };
    } catch (error) {
      refusal ??= error;
    }
  }
  throw new BadRequestError(
    `${row.name}: ${refusal instanceof Error ? refusal.message : `no saved credential serves ${subagent.label} to subagents${picked.thinking ? ` at ${picked.thinking} thinking` : ""}`}`,
  );
}
