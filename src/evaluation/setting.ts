import { findModel, type Model, models, type ThinkingLevel } from "../contracts/models.js";
import { findListedModel, isGateway } from "../gateway/registry.js";
import type { Harness } from "../gateway/routing.js";
import { recordedModelLabel } from "./model-label.js";
import type { EvaluationInput, EvaluationRun, SubagentModel } from "./types.js";

/**
 * A setting is a model, harness, and reasoning level, plus the run condition its trials ran under
 * and the model its subagents ran on, when it has either. The Results page and published releases
 * both group a run's trials by it.
 */
export interface Setting {
  /** Stable identity across provider, sign-in, and endpoint changes: the parts as JSON. */
  key: string;
  /** Public identity of the setting: the parts joined with `|`. */
  id: string;
  catalogId: string;
  modelName: string;
  label: string;
  harness: Harness;
  reasoningLevel: ThinkingLevel;
  provider: NonNullable<EvaluationInput["credentials"]>["provider"];
  custom: boolean;
  /** The run condition its trials ran under (conditions.ts); none for the baseline. */
  condition?: {
    readonly id: string;
    readonly name: string;
    /** The repo ablation its tasks ran in, when it names one; the name joins the saved harness's. */
    readonly environment?: { readonly id: number; readonly name: string };
  };
  /** The model its subagents ran on (subagents.ts), when not its own. */
  subagent?: { readonly catalogId: string; readonly label: string };
  /** The Dari router it ran on, when not the default one. */
  router?: { readonly id: string; readonly name: string };
}

/** A Dari router's part of a setting's key, marked so it never reads as a condition's id. */
export function routerPart(router: { readonly id: string }): string {
  return `router:${router.id}`;
}

/**
 * A subagent model's part of a setting's key: its catalog id, so the setting is the same whatever
 * credential served the subagents, marked so it never reads as a condition's id.
 */
export function subagentPart(subagent: Pick<SubagentModel, "catalogId">): string {
  return `subagent:${subagent.catalogId}`;
}

/** A thinking level as a label names it: "High", "X-High". */
const levelName = (level: ThinkingLevel) =>
  level === "xhigh" ? "X-High" : level.charAt(0).toUpperCase() + level.slice(1);

/**
 * The name a run on a Dari connection gives a model with no vendor key by (vendors.ts): as
 * OpenRouter spells it, never by the plan that resold it (`opencode-go/glm-5.3`).
 */
function dariModelName(run: EvaluationRun, catalog: Model | undefined): string {
  if (catalog) return `openrouter/${catalog.openRouter}`;
  return findListedModel(run.model) ? `openrouter/${run.model}` : run.modelName;
}

/** The setting a run's trials on `harness` belong to, or undefined when the run has no credentials. */
export function settingOf(run: EvaluationRun, harness: Harness): Setting | undefined {
  if (!run.credentials) return undefined;
  const custom = run.credentials.provider === "custom";
  const dari = run.credentials.provider === "dari-link";
  // Curated models use one id on their direct provider and another on the gateways, and a Dari
  // plan that resells one names it under the plan (`opencode-go/glm-5.3`), as runs saved before
  // the Run page matched those to the catalog still do.
  const catalog =
    findModel(run.model) ??
    (isGateway(run.credentials.provider)
      ? models.find((model) => model.openRouter === run.model)
      : dari
        ? findModel(run.model.slice(run.model.lastIndexOf("/") + 1))
        : undefined);
  // Custom models are recorded as `openai/<typed name>`; the typed name is the identity.
  const typed = custom ? run.modelName.replace(/^openai\//, "") : undefined;
  const catalogId = custom ? "custom" : (catalog?.id ?? run.model);
  const model = custom ? `custom/${typed}` : catalogId;
  const reasoningLevel = run.thinking ?? "default";
  const { condition, subagent } = run;
  const router = run.credentials.provider === "dari" ? run.router : undefined;
  // A condition and a subagent model are further parts, so every other setting keeps the key it
  // always had.
  const parts = [
    model,
    harness,
    reasoningLevel,
    ...(condition ? [condition.id] : []),
    ...(subagent ? [subagentPart(subagent)] : []),
    // The default router keeps the key Dari settings always had; each named one is its own.
    ...(router ? [routerPart(router)] : []),
  ];
  const base =
    typed ?? catalog?.label ?? findListedModel(run.model)?.label ?? recordedModelLabel(run);
  // A level the condition picked for its subagents is part of its id, so of the key; the label
  // says it, since a setting at another level is named for the same two models.
  const level = condition?.subagent?.thinking;
  const label = router ? `${base} (${router.name})` : base;
  const delegates = subagent && `${subagent.label}${level ? ` (${levelName(level)})` : ""}`;
  return {
    key: JSON.stringify(parts),
    id: parts.join("|"),
    catalogId,
    modelName:
      typed ??
      (catalog?.vendor
        ? `${catalog.vendor}/${catalog.id}`
        : dari
          ? dariModelName(run, catalog)
          : run.modelName),
    // Every chart, table and page shows a setting by its label, so the label names both models.
    label: delegates ? `${label} + ${delegates} Subagents` : label,
    harness,
    reasoningLevel,
    // This describes the model's vendor, not the credential route of a selected trial.
    provider: custom ? "custom" : (catalog?.vendor ?? run.credentials.provider),
    custom,
    ...(condition
      ? {
          condition: {
            id: condition.id,
            name: condition.name,
            ...(condition.environment ? { environment: condition.environment } : {}),
          },
        }
      : {}),
    ...(subagent ? { subagent: { catalogId: subagent.catalogId, label: subagent.label } } : {}),
    ...(router ? { router: { id: router.id, name: router.name } } : {}),
  };
}
