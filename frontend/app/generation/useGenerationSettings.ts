import React from "react";
import {
  credentialedSandbox,
  type GenerationSelection,
  type GenerationSettings,
} from "../../../src/contracts/generation";
import { fetchGenerationOptions } from "../../shared/api/client";
import type { GenerationOptions } from "../../shared/generation/GenerationFields";
import {
  defaultGenerationSettings,
  generationSelectionProblem,
  initialGenerationSelection,
  readGenerationSettings,
  rememberGenerationSettings,
  withDefaultCredentials,
} from "../../shared/generation/generation-defaults";

// The old format saved resolved defaults even when no model was picked. Keep the original
// values until the user confirms them or asks to recompute the ambiguous roles.
const LEGACY_DEFAULT_MODEL = "gpt-6.1-sol";
const withoutLegacyDefault = (id?: string) => (id === LEGACY_DEFAULT_MODEL ? undefined : id);

function displayed(draft: GenerationSelection): GenerationSettings {
  return {
    ...draft,
    authorModel: draft.authorModel ?? "",
    verifierModel: draft.verifierModel ?? "",
  };
}

export function useGenerationSettings(org: string, fullName: string, enabled = true) {
  const legacyKey = `selfbench-generation:${org}:${fullName}`;
  const key = `${legacyKey}:v2`;
  const [settings, updateSettings] = React.useState<GenerationSettings>(defaultGenerationSettings);
  const draft = React.useRef<GenerationSelection>(initialGenerationSelection);
  const currentKey = React.useRef(key);
  const [options, setOptions] = React.useState<GenerationOptions | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [retry, setRetry] = React.useState(0);
  const [reviewSavedModels, setReviewSavedModels] = React.useState(false);

  const setSettings = (value: GenerationSettings, modelField?: "authorModel" | "verifierModel") => {
    const authorChanged =
      modelField === "authorModel" || value.authorModel !== settings.authorModel;
    const verifierChanged =
      modelField === "verifierModel" || value.verifierModel !== settings.verifierModel;
    const sandboxChanged = value.sandbox !== settings.sandbox;
    if (sandboxChanged) {
      value = {
        ...value,
        sandboxCredentialId: undefined,
        harborEnvironment: credentialedSandbox(value.sandbox) ? value.sandbox : undefined,
        harborCredentialId: undefined,
      };
      if (value.sandbox !== "vercel") value = { ...value, sandboxImage: undefined };
    }
    const modelCredentialId =
      value.modelCredentialId !== settings.modelCredentialId
        ? value.modelCredentialId
        : draft.current.modelCredentialId;
    const selected: GenerationSelection = {
      ...value,
      authorModel: authorChanged ? value.authorModel : draft.current.authorModel,
      verifierModel: verifierChanged ? value.verifierModel : draft.current.verifierModel,
      modelCredentialId,
    };
    const shouldResolve =
      sandboxChanged ||
      value.harborEnvironment !== settings.harborEnvironment ||
      value.modelAccess !== settings.modelAccess ||
      value.modelCredentialId !== settings.modelCredentialId ||
      authorChanged ||
      verifierChanged;
    const next = options && shouldResolve ? withDefaultCredentials(selected, options) : value;
    draft.current = {
      ...next,
      authorModel: selected.authorModel,
      verifierModel: selected.verifierModel,
      modelCredentialId:
        modelCredentialId === next.modelCredentialId ? modelCredentialId : undefined,
    };
    updateSettings(next);
    rememberGenerationSettings(reviewSavedModels ? legacyKey : key, draft.current);
  };

  const confirmSavedModels = (useRecommended: boolean) => {
    if (!options) return;
    if (useRecommended) {
      draft.current = {
        ...draft.current,
        authorModel: withoutLegacyDefault(draft.current.authorModel),
        verifierModel: withoutLegacyDefault(draft.current.verifierModel),
      };
    }
    const next = withDefaultCredentials(draft.current, options);
    updateSettings(next);
    setReviewSavedModels(false);
    rememberGenerationSettings(key, draft.current);
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: retry reloads the same options.
  React.useEffect(() => {
    if (!enabled) return;
    const saved = readGenerationSettings(key);
    const legacy = saved ? undefined : readGenerationSettings(legacyKey);
    const ambiguous =
      legacy?.authorModel === LEGACY_DEFAULT_MODEL ||
      legacy?.verifierModel === LEGACY_DEFAULT_MODEL;
    setReviewSavedModels(ambiguous);
    const initial = saved ?? legacy ?? (currentKey.current === key ? draft.current : undefined);
    draft.current = initial ?? initialGenerationSelection;
    currentKey.current = key;
    updateSettings(displayed(draft.current));
    let active = true;
    let request = 0;
    setOptions(null);
    setError(null);
    const refresh = () => {
      const current = ++request;
      void fetchGenerationOptions(org, fullName).then(
        (result) => {
          if (!active || request !== current) return;
          const next = withDefaultCredentials(draft.current, result);
          updateSettings(next);
          if (initial && !ambiguous) rememberGenerationSettings(key, draft.current);
          setOptions(result);
          setError(null);
        },
        (cause: Error) => {
          if (!active || request !== current) return;
          setOptions(null);
          setError(cause.message);
        },
      );
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
    };
  }, [org, fullName, enabled, retry, key, legacyKey]);
  const valid =
    !!options?.available && !error && generationSelectionProblem(settings, options) === undefined;
  return {
    settings,
    setSettings,
    options,
    error,
    valid,
    reviewSavedModels,
    confirmSavedModels,
    reload: () => setRetry((value) => value + 1),
  };
}
