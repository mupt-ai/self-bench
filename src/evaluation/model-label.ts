// How a run's model is named for people, shared with the web app, so no Node imports.
import { findModel } from "../contracts/models.js";
import { dariModelName, findListedModel } from "../gateway/registry.js";
import type { EvaluationRun } from "./types.js";

/** The route a run on a Dari connection records its model under: `dari-link/openai/gpt-6.1-terra`. */
const DARI_LINK_ROUTE = "dari-link/";

type NamedRun = Pick<EvaluationRun, "model" | "modelName" | "modelLabel" | "credentials">;

/** Whether a run reached its model through a Dari connection. */
function onDariLink(run: NamedRun): boolean {
  return run.credentials?.provider === "dari-link" || run.modelName.startsWith(DARI_LINK_ROUTE);
}

/** A model's name without its vendor or the plan that resold it: `glm-5.3` for `opencode-go/glm-5.3`. */
const bareName = (id: string) => id.slice(id.lastIndexOf("/") + 1);

/**
 * The name a run's model goes by when nothing better names it: the label the run recorded. Runs on
 * a Dari connection recorded Dari's route (`dari-link/openai/gpt-6.1-terra`) as their label until
 * runs recorded the connection's name for the model, and a route is never a model's name, so for
 * those it is the catalog's name, a gateway's, the connection's, Dari's, or at the least the model's
 * bare id (`gpt-6.1-terra`). Every other run keeps its recorded label.
 */
export function recordedModelLabel(run: NamedRun): string {
  if (!onDariLink(run)) return run.modelLabel;
  const id = run.modelName.startsWith(DARI_LINK_ROUTE)
    ? run.modelName.slice(DARI_LINK_ROUTE.length)
    : run.model;
  return (
    findModel(run.model)?.label ??
    findModel(bareName(id))?.label ??
    findListedModel(id)?.label ??
    // A recorded name is the connection's; an id always has a vendor or plan before a slash.
    (run.modelLabel.includes("/") ? undefined : run.modelLabel) ??
    dariModelName(id) ??
    bareName(id)
  );
}

/** A run as the API gives it: labelled by its model's name, whatever route it recorded. */
export function withRecordedModelLabel<Run extends NamedRun>(run: Run): Run {
  const modelLabel = recordedModelLabel(run);
  return modelLabel === run.modelLabel ? run : { ...run, modelLabel };
}
