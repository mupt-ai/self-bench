import { Layers } from "lucide-react";
import React from "react";
import { Link } from "react-router";
import { MAX_FOCUS_LENGTH } from "../../../../src/contracts/config/execution-limits";
import type { localModels } from "../../../../src/contracts/local-generation";
import { GenerationFields } from "../generation/GenerationFields";
import { generationSelectionProblem } from "../generation/generation-defaults";
import { useGenerationSettings } from "../generation/useGenerationSettings";
import { cn } from "../primitives/cn";
import { Dialog, DialogFooter, DialogHeader } from "../primitives/Dialog";
import { InfoTooltip } from "../primitives/tooltip";
import { Button, controlStyles, fieldStyles } from "../primitives/ui";
import { covered, setupCoverage } from "../setup/readiness";
import { SetupCallout } from "../setup/SetupCallout";
import { BatchCounts } from "./BatchCounts";
import { BatchUnitPicker } from "./BatchUnitPicker";
import {
  type BatchRepoId,
  BatchRequestError,
  type BatchUnit,
  type CandidateCounts,
  startBatch,
  validCandidateCounts,
} from "./batch-api";
import {
  BatchExecution,
  LocalBatchFields,
  localBatchSettings,
  preferredLocalModel,
  withBatchSandbox,
} from "./LocalBatchFields";
import { batchPath } from "./presentation";

function storedFocus(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function rememberFocus(key: string, focus: string) {
  try {
    if (focus.trim()) window.localStorage.setItem(key, focus);
    else window.localStorage.removeItem(key);
  } catch {}
}

export interface GenerateBatchProps {
  repoId: BatchRepoId;
  disabled?: boolean;
  variant?: "primary" | "secondary";
  /** Open the submitted batch, including starts whose confirmation was interrupted. */
  onStarted?: (runId: string, warning?: string) => void;
}

/** One dialog: candidate counts and generation settings, submitted together. */
export function GenerateBatch({
  repoId,
  onStarted,
  disabled,
  variant = "secondary",
}: GenerateBatchProps) {
  const [open, setOpen] = React.useState(false);
  const [counts, setCounts] = React.useState<CandidateCounts>({ easy: 1, medium: 1, hard: 1 });
  const [error, setError] = React.useState<string>();
  const [busy, setBusy] = React.useState(false);
  const [unconfirmed, setUnconfirmed] = React.useState(false);
  const submitting = React.useRef(false);
  const closeButton = React.useRef<HTMLButtonElement>(null);
  const { org, fullName } = repoId;
  const focusKey = `selfbench-batch-focus:${org}:${fullName}`;
  const [focus, setFocus] = React.useState(() => storedFocus(focusKey));
  const [unit, setUnit] = React.useState<BatchUnit>("feature");
  const features = unit === "feature";
  const [local, setLocal] = React.useState(false);
  const [model, setModel] = React.useState<(typeof localModels)[number]>(preferredLocalModel);
  const {
    settings,
    setSettings,
    options,
    error: optionsError,
    valid: sharedValid,
    reload,
    reviewSavedModels,
    confirmSavedModels,
  } = useGenerationSettings(org, fullName, open);
  const localSettings = localBatchSettings(settings, model);
  const updateSandbox = (value: typeof settings) => setSettings(withBatchSandbox(settings, value));
  const valid = local
    ? !features && !!options?.localGeneration && !generationSelectionProblem(localSettings, options)
    : sharedValid;
  const canGenerate = valid && (local || !reviewSavedModels) && validCandidateCounts(counts);
  // Without a model or sandbox it can run on, the settings would be empty selects.
  const coverage = options?.available
    ? setupCoverage(options.credentials, {
        models: options.managed?.models,
        sandbox: options.managed?.sandbox || options.sandboxes.includes("docker"),
      }).generate
    : undefined;
  const submit = async () => {
    if (submitting.current || unconfirmed || !canGenerate) return;
    submitting.current = true;
    setBusy(true);
    setError(undefined);
    try {
      rememberFocus(focusKey, focus);
      const result = await startBatch(
        { org, fullName },
        counts,
        local ? localSettings : settings,
        focus,
        unit,
      );
      setOpen(false);
      onStarted?.(result.runId);
    } catch (cause) {
      if (cause instanceof BatchRequestError && cause.runId) {
        setOpen(false);
        onStarted?.(cause.runId, cause.message);
      } else {
        const uncertain = !(cause instanceof BatchRequestError) || (cause.status ?? 0) >= 500;
        setUnconfirmed(uncertain);
        setError(
          uncertain
            ? "Batch start could not be confirmed. Check batch history before starting another."
            : cause.message,
        );
      }
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  return (
    <>
      <Button
        type="button"
        variant={variant}
        disabled={disabled}
        onClick={() => {
          setError(undefined);
          setUnconfirmed(false);
          setLocal(false);
          setOpen(true);
        }}
      >
        <Layers className="size-4" aria-hidden="true" />
        Generate Batch
      </Button>
      {open && (
        <Dialog
          aria-labelledby="generate-batch-title"
          size="large"
          initialFocus={closeButton}
          busy={busy}
          onDismiss={() => setOpen(false)}
        >
          <DialogHeader
            title="Generate Batch"
            titleId="generate-batch-title"
            description={<span className="font-mono">{fullName}</span>}
            onClose={() => setOpen(false)}
            closeRef={closeButton}
            busy={busy}
          />
          <form
            className="min-w-0"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <div className="px-4 pt-6 pb-6 sm:px-6">
              <BatchUnitPicker unit={unit} disabled={busy || local} onChange={setUnit} />
              <BatchCounts
                features={features}
                counts={counts}
                disabled={busy}
                onChange={setCounts}
              />
              <label htmlFor="batch-focus" className={cn(fieldStyles, "mt-8")}>
                <span className="flex items-center gap-1.5">
                  {features ? "Feature" : "Focus"}
                  <InfoTooltip
                    label={
                      features
                        ? "Optional. Describe the feature you want a task for; discovery searches the repository's whole history for the PRs that built it. Leave blank to have it find features in recent PRs."
                        : "Optional. Describe the PRs discovery should pick. With a focus, it searches further back and may return fewer candidates."
                    }
                  />
                </span>
                <textarea
                  id="batch-focus"
                  aria-label={features ? "Feature" : "Focus"}
                  rows={3}
                  maxLength={MAX_FOCUS_LENGTH}
                  placeholder={
                    features
                      ? "Session replay network recording: capturing requests, filtering, and showing them in the player"
                      : "Complex Next.js features: App Router, server actions, middleware, caching"
                  }
                  className={cn(controlStyles, "h-auto resize-y py-2")}
                  value={focus}
                  disabled={busy}
                  onChange={(event) => setFocus(event.target.value)}
                />
              </label>
              <div className="mt-8">
                {options?.localGeneration && (
                  <BatchExecution
                    local={local}
                    disabled={busy}
                    onChange={(useLocal) => {
                      setLocal(useLocal);
                      if (useLocal) setUnit("pull_request");
                    }}
                  />
                )}
                {optionsError ? (
                  <div role="alert" className="space-y-3 text-sm text-destructive">
                    <p>{optionsError}</p>
                    <Button type="button" onClick={reload}>
                      Try Again
                    </Button>
                  </div>
                ) : !options ? (
                  <p role="status" className="text-sm text-muted-foreground">
                    Loading generation settings…
                  </p>
                ) : local ? (
                  <LocalBatchFields
                    disabled={busy}
                    options={options}
                    model={model}
                    onModel={setModel}
                    value={localSettings}
                    onChange={updateSandbox}
                  />
                ) : coverage && !covered(coverage) ? (
                  <SetupCallout
                    coverage={coverage}
                    action="generate tasks"
                    hint="Add a shared model API key to generate tasks. Saved subscriptions are for evaluations."
                    onOpen={() => setOpen(false)}
                  />
                ) : (
                  <GenerationFields
                    value={settings}
                    onChange={setSettings}
                    options={options}
                    disabled={busy}
                    reviewSavedModels={reviewSavedModels ? confirmSavedModels : undefined}
                  />
                )}
              </div>
            </div>
            <DialogFooter className="sticky bottom-0 justify-between bg-card">
              <span className="text-sm text-muted-foreground">
                {validCandidateCounts(counts)
                  ? `${counts.easy + counts.medium + counts.hard} Candidates`
                  : "Set Candidate Counts"}
              </span>
              <Button
                type="submit"
                variant="primary"
                disabled={busy || unconfirmed || !canGenerate}
              >
                {busy ? "Starting…" : "Generate"}
              </Button>
            </DialogFooter>
          </form>
          {error && (
            <p className="border-t border-border p-4 text-sm text-destructive sm:px-6" role="alert">
              {error}
              {unconfirmed && (
                <Link to={batchPath(fullName)} className="mt-2 block text-foreground underline">
                  View Batch Generation
                </Link>
              )}
            </p>
          )}
        </Dialog>
      )}
    </>
  );
}
