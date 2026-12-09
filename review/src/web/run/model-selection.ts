import { dariRouterId } from "../../../../src/db/credential-endpoints";
import type { CredentialInfo } from "../../../../src/db/credentials";
import type { RunBatchDraft } from "../../../../src/evaluation/batches/create";
import type { CatalogModel } from "../../../../src/evaluation/catalog";
import { defaultThinking, thinkingOptions } from "../../../../src/evaluation/models";
import {
  credentialRoute,
  type RouteCredential,
} from "../../../../src/evaluation/trials/link-routes";
import type { Harness } from "../evaluation/api";

export const customModel: CatalogModel = {
  id: "custom",
  provider: "custom",
  model: "",
  label: "Custom Model",
  harnesses: ["pi"],
  source: "",
};

/** The prefix of a saved custom model's picker ID: `saved:<credential id>:<model id>`. */
const SAVED = "saved:";

/**
 * Each custom endpoint's saved model IDs as picker entries, labelled with their credential. They
 * stand for the Custom Model on that credential with that model ID (savedSelection).
 */
export function savedCustomModels(credentials: readonly CredentialInfo[]): CatalogModel[] {
  return credentials.flatMap((credential) =>
    credential.kind === "custom"
      ? (credential.models ?? []).map((model) => ({
          ...customModel,
          id: `${SAVED}${credential.id}:${model}`,
          model,
          label: `${model} (${credential.name})`,
        }))
      : [],
  );
}

/** The Custom Model selection a saved entry stands for, or undefined for any other model. */
export function savedSelection(
  model: CatalogModel,
  credentials: CredentialInfo[],
  requestedHarness?: Harness,
): RunBatchDraft["models"][number] | undefined {
  if (!model.id.startsWith(SAVED)) return undefined;
  const credentialId = model.id.slice(SAVED.length, model.id.indexOf(":", SAVED.length));
  const credential = credentials.find((entry) => entry.id === credentialId);
  if (!credential) return undefined;
  const picked =
    nextModelSelection(customModel, [credential], requestedHarness) ??
    nextModelSelection(customModel, [credential]);
  return {
    catalogId: customModel.id,
    customModel: model.model,
    credentialId,
    harnesses: picked?.harnesses ?? [],
  };
}

/** The picker entry a selection shows: its saved custom model when it is one. */
export function pickerValue(selection: RunBatchDraft["models"][number]): string {
  return selection.catalogId === customModel.id && selection.customModel && selection.credentialId
    ? `${SAVED}${selection.credentialId}:${selection.customModel}`
    : selection.catalogId;
}

export function nextModelSelection(
  model: CatalogModel,
  credentials: CredentialInfo[],
  requestedHarness?: Harness,
): RunBatchDraft["models"][number] | undefined {
  for (const credential of credentials) {
    const harness = credentialRoute(model, credential)?.harnesses.find(
      (candidate) => !requestedHarness || requestedHarness === candidate,
    );
    if (harness) return { catalogId: model.id, credentialId: credential.id, harnesses: [harness] };
  }
  return undefined;
}

/** Whether the credential's route for the model runs every harness. */
export function credentialRunsAll(
  model: CatalogModel,
  credential: CredentialInfo,
  harnesses: Harness[],
): boolean {
  const route = credentialRoute(model, credential);
  return !!route && harnesses.every((harness) => route.harnesses.includes(harness));
}

/**
 * Whether `candidate` repeats a selection: the same model, harness (and saved harness), effective
 * thinking level and subagent model, whatever credentials serve them.
 * A row without a chosen level runs at its route's default, which depends on its credential.
 */
export function hasModelSelection(
  model: CatalogModel,
  selections: RunBatchDraft["models"],
  candidate: RunBatchDraft["models"][number],
  credentials: readonly (Pick<CredentialInfo, "id" | "endpoint"> & RouteCredential)[],
): boolean {
  // Each Dari router is a configuration of its own, so two Dari keys naming different routers
  // are two rows; the default router is one, whichever key serves it.
  const routerOf = (selection: RunBatchDraft["models"][number]) => {
    const credential = credentials.find((entry) => entry.id === selection.credentialId);
    if (credential?.kind !== "dari") return "";
    // The default router is one whether its credential leaves the endpoint blank or names /v1.
    return dariRouterId(credential.endpoint) ?? "";
  };
  const effectiveThinking = (selection: RunBatchDraft["models"][number]) => {
    const credential = credentials.find((entry) => entry.id === selection.credentialId);
    const route = credential ? credentialRoute(model, credential) : undefined;
    return (
      selection.thinking ?? defaultThinking(thinkingOptions(route ?? model, selection.harnesses))
    );
  };
  return selections.some(
    (selection) =>
      selection.catalogId === candidate.catalogId &&
      (selection.customModel ?? "") === (candidate.customModel ?? "") &&
      selection.subagent?.catalogId === candidate.subagent?.catalogId &&
      // A saved harness is a configuration of its own beside the same agent as it is.
      selection.harness === candidate.harness &&
      routerOf(selection) === routerOf(candidate) &&
      effectiveThinking(selection) === effectiveThinking(candidate) &&
      selection.harnesses.some((harness) => candidate.harnesses.includes(harness)),
  );
}

export function hasDuplicateModelSelections(
  models: CatalogModel[],
  selections: RunBatchDraft["models"],
  credentials: readonly (Pick<CredentialInfo, "id" | "endpoint"> & RouteCredential)[],
): boolean {
  return selections.some((selection, index) => {
    const model = models.find((entry) => entry.id === selection.catalogId);
    return !!model && hasModelSelection(model, selections.slice(0, index), selection, credentials);
  });
}
