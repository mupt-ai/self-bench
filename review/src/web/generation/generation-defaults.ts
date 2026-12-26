import {
  credentialedSandbox,
  type GenerationSandbox,
  type GenerationSelection,
  type GenerationSettings,
  generationDraftSchema,
  generationSandboxLabels,
  generationSettingsSchema,
} from "../../../../src/contracts/generation";
import { findModel } from "../../../../src/contracts/models";
import type { CredentialInfo } from "../../../../src/db/credentials";
import type { CatalogModel } from "../../../../src/gateway/catalog";
import {
  defaultGenerationModels,
  recommendedGenerationModel,
} from "../../../../src/generation/settings/defaults";
import { generationCredentialRuns, managedRuns } from "../../../../src/generation/settings/models";
import type { GenerationOptions } from "./GenerationFields";

export const initialGenerationSelection: GenerationSelection = {
  reasoning: "high",
  modelAccess: "managed",
  sandbox: "managed",
};

export const defaultGenerationSettings: GenerationSettings = {
  ...initialGenerationSelection,
  authorModel: "",
  verifierModel: "",
};

export function readGenerationSettings(key: string): GenerationSelection | undefined {
  try {
    const parsed = generationDraftSchema.safeParse(
      JSON.parse(window.localStorage.getItem(key) ?? "null"),
    );
    if (!parsed.success || parsed.data.modelAccess === "local") return undefined;
    // The hosted E2B UI now manages templates automatically. Old saved overrides
    // are no longer editable and must not silently override the managed template.
    return parsed.data.sandbox === "e2b"
      ? { ...parsed.data, sandboxImage: undefined }
      : parsed.data;
  } catch {
    return undefined;
  }
}

export function rememberGenerationSettings(key: string, value: GenerationSelection) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

/** The run's author and verifier models among those offered; undefined where one is not. */
function chosenModels(
  value: Pick<GenerationSettings, "authorModel" | "verifierModel">,
  models: readonly CatalogModel[],
): (CatalogModel | undefined)[] {
  return [value.authorModel, value.verifierModel].map((id) =>
    models.find((model) => model.id === id),
  );
}

/** Whether one stored credential can run both of the run's models. */
function modelCredentialMatches(
  credential: CredentialInfo,
  models: readonly (CatalogModel | undefined)[],
): boolean {
  return models.every((model) => !!model && generationCredentialRuns(model, credential));
}

/** Coerces the settings onto what this deployment actually offers, filling empty defaults. */
export function withDefaultCredentials(
  value: GenerationSelection,
  options: GenerationOptions,
): GenerationSettings {
  const managedModels = options.managed?.models === true;
  const managedSandbox = options.managed?.sandbox === true;
  const offered = (sandbox: GenerationSandbox) =>
    sandbox === "managed" ? managedSandbox : options.sandboxes.includes(sandbox);
  // An unoffered choice falls back to what needs no credential: managed, else the deployment's
  // own Docker, else Modal on a stored credential.
  const sandbox: GenerationSandbox = offered(value.sandbox)
    ? value.sandbox
    : managedSandbox
      ? "managed"
      : offered("docker")
        ? "docker"
        : "modal";
  const modelAccess = managedModels ? value.modelAccess : "credential";
  const choices = (credential?: CredentialInfo) =>
    defaultGenerationModels(value, options.models, credential);
  const compatible = (credential: CredentialInfo) => {
    const pair = choices(credential);
    return pair && modelCredentialMatches(credential, chosenModels(pair, options.models))
      ? pair
      : undefined;
  };
  let modelCredentialId = modelAccess === "managed" ? undefined : value.modelCredentialId;
  let credential = options.credentials.find((item) => item.id === modelCredentialId);
  if (modelAccess === "credential" && !modelCredentialId) {
    const candidates = options.credentials.flatMap((item) => {
      const pair = compatible(item);
      if (!pair) return [];
      const id = !value.authorModel
        ? pair.authorModel
        : !value.verifierModel
          ? pair.verifierModel
          : undefined;
      return [{ item, id: id === undefined ? id : (findModel(id)?.nativeModel ?? id) }];
    });
    const first = recommendedGenerationModel((id) =>
      candidates.some((candidate) => candidate.id === id),
    );
    const preferred = first ? candidates.filter((candidate) => candidate.id === first) : candidates;
    credential = (preferred.find(({ item }) => item.auth === "api-key") ?? preferred[0])?.item;
    modelCredentialId = credential?.id;
  }
  const models = modelAccess === "managed" || credential ? choices(credential) : undefined;
  const next: GenerationSettings = {
    ...value,
    authorModel: models?.authorModel ?? value.authorModel ?? "",
    verifierModel: models?.verifierModel ?? value.verifierModel ?? "",
    modelAccess,
    modelCredentialId,
    sandbox,
  };
  const fill = (kind: string, current?: string) => {
    if (current) return current;
    return options.credentials.find((item) => item.kind === kind && item.auth === "api-key")?.id;
  };
  if (!credentialedSandbox(next.sandbox)) {
    // Managed and Docker sandboxes take no credentials or separate verification.
    const {
      sandboxCredentialId: _sandbox,
      sandboxImage: _image,
      harborEnvironment: _harbor,
      harborCredentialId: _harborCredential,
      ...rest
    } = next;
    return rest;
  }
  const harborEnvironment = next.harborEnvironment ?? next.sandbox;
  return {
    ...next,
    harborEnvironment,
    sandboxCredentialId: fill(next.sandbox, next.sandboxCredentialId),
    harborCredentialId: fill(harborEnvironment, next.harborCredentialId),
  };
}

/** Short facts shown while the generation panel is collapsed. */
export function generationSettingsSummary(
  value: GenerationSettings,
  models: readonly CatalogModel[],
): string {
  const [author, verifier] = chosenModels(value, models).map(
    (model, index) => model?.label ?? (index ? value.verifierModel : value.authorModel),
  );
  if (!author || !verifier) return "Choose generation models.";
  const model = author === verifier ? author : `${author} / ${verifier}`;
  const reasoning = `${value.reasoning.charAt(0).toUpperCase()}${value.reasoning.slice(1)} Reasoning`;
  if (value.modelAccess === "managed" && value.sandbox === "managed")
    return `${model} · ${reasoning} · Managed`;
  const access = value.modelAccess === "managed" ? "Managed Models" : "My Credentials";
  const sandbox =
    value.sandbox === "managed" ? "Managed Sandboxes" : generationSandboxLabels[value.sandbox];
  return `${model} · ${reasoning} · ${access} · ${sandbox}`;
}

/** Why the current selection cannot be submitted yet, for the panel's auto-expand and validity. */
export function generationSelectionProblem(
  value: GenerationSettings,
  options: GenerationOptions,
): string | undefined {
  if (!options.available) return "Generation is not available.";
  if (!generationSettingsSchema.safeParse(value).success) return "Settings are incomplete.";
  const models = chosenModels(value, options.models);
  if (value.modelAccess !== "local" && !models[0]) return "Choose an author model.";
  if (value.modelAccess !== "local" && !models[1]) return "Choose a verifier model.";
  if (value.modelAccess === "managed") {
    if (options.managed?.models !== true) return "Choose a model credential.";
    if (!models.every((model) => model && managedRuns(model)))
      return "Choose models that managed access offers.";
  } else if (
    value.modelAccess === "credential" &&
    !options.credentials.some(
      (item) => item.id === value.modelCredentialId && modelCredentialMatches(item, models),
    )
  )
    return "Choose a model credential.";
  if (value.sandbox === "managed") {
    if (options.managed?.sandbox !== true) return "Choose a sandbox and its credential.";
  } else if (value.sandbox === "docker") {
    if (!options.sandboxes.includes("docker")) return "Choose a sandbox and its credential.";
  } else {
    if (
      !options.credentials.some(
        (item) =>
          item.id === value.sandboxCredentialId &&
          item.kind === value.sandbox &&
          item.auth === "api-key",
      )
    )
      return `Choose a ${generationSandboxLabels[value.sandbox]} credential.`;
    if (
      !options.credentials.some(
        (item) =>
          item.id === value.harborCredentialId &&
          item.kind === value.harborEnvironment &&
          item.auth === "api-key",
      )
    )
      return "Choose a Harbor verification credential.";
  }
  if (
    (value.modelAccess === "managed" || value.sandbox === "managed") &&
    options.billing?.configured === true &&
    options.billing.eligible === false
  )
    return "Set up billing to use managed models or sandboxes.";
  return undefined;
}

/**
 * Field hints, which mention managed access and the deployment's own Docker only where it
 * offers them.
 */
export function generationHints(managed: { models: boolean; sandbox: boolean }, docker = false) {
  return {
    modelAccess: managed.models
      ? "Managed runs on SelfBench's account — no credential needed, and usage is tracked per run. With My Credentials, the models run on a credential you store."
      : "The models run on a credential you store.",
    sandbox: [
      managed.sandbox
        ? "Managed sandboxes run on SelfBench's account — nothing to configure, usage tracked per run. The other options run on a credential you store."
        : "Sandboxes run on a credential you store.",
      ...(docker
        ? [
            "Docker runs on this deployment's own machines, generation and verification alike, with no credential.",
          ]
        : []),
    ].join(" "),
    charges:
      managed.models || managed.sandbox
        ? "Each PR starts a separate workflow. Managed model and sandbox usage is tracked per run; stored credentials may incur charges on your own accounts."
        : "Each PR starts a separate workflow. Stored credentials may incur charges on your own accounts.",
  };
}
