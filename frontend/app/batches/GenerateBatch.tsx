import React from "react";
import { Link, useLocation } from "react-router";
import {
  MAX_CANDIDATES_PER_RUN,
  MAX_FOCUS_LENGTH,
} from "../../../src/contracts/config/execution-limits";
import { FEATURE_TIER_PRS } from "../../../src/contracts/feature-tiers";
import { GenerationFields } from "../../shared/generation/GenerationFields";
import { cn } from "../../shared/ui/cn";
import { InfoTooltip } from "../../shared/ui/tooltip";
import { Button, controlStyles, fieldStyles, Input } from "../../shared/ui/ui";
import { useGenerationSettings } from "../generation/useGenerationSettings";
import { covered, setupCoverage } from "../setup/readiness";
import { SetupCallout } from "../setup/SetupCallout";
import { BatchSheet, GenerateBatchButton } from "./BatchSheet";
import { BatchUnitPicker } from "./BatchUnitPicker";
import {
  type BatchRepoId,
  BatchRequestError,
  type BatchUnit,
  type CandidateCounts,
  startBatch,
  validCandidateCounts,
} from "./batch-api";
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
  /** A warning identifies a batch whose start could not be confirmed. */
  onStarted?: (runId: string, warning?: string) => void;
}

const TOTAL = `1–${MAX_CANDIDATES_PER_RUN} candidates total.`;
const FEATURE_TIERS = `A feature's tier is how many PRs built it: easy ${FEATURE_TIER_PRS.easy}, medium ${FEATURE_TIER_PRS.medium}, hard ${FEATURE_TIER_PRS.hard}.`;

/** Candidate counts and generation settings, submitted together in one panel. */
export function GenerateBatch({ repoId, onStarted, disabled }: GenerateBatchProps) {
  const { search } = useLocation();
  const [open, setOpen] = React.useState(false);
  const [counts, setCounts] = React.useState<CandidateCounts>({ easy: 1, medium: 1, hard: 1 });
  const [error, setError] = React.useState<string>();
  const [busy, setBusy] = React.useState(false);
  const [unconfirmed, setUnconfirmed] = React.useState(false);
  const submitting = React.useRef(false);
  const { org, fullName } = repoId;
  const focusKey = `selfbench-batch-focus:${org}:${fullName}`;
  const [focus, setFocus] = React.useState(() => storedFocus(focusKey));
  const [unit, setUnit] = React.useState<BatchUnit>("feature");
  const features = unit === "feature";
  const {
    settings,
    setSettings,
    options,
    error: optionsError,
    valid,
    reload,
    reviewSavedModels,
    confirmSavedModels,
  } = useGenerationSettings(org, fullName, open);
  const canGenerate = valid && !reviewSavedModels && validCandidateCounts(counts);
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
      const result = await startBatch({ org, fullName }, counts, settings, focus, unit);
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
      <GenerateBatchButton
        disabled={!!disabled}
        onClick={() => {
          setError(undefined);
          setUnconfirmed(false);
          setOpen(true);
        }}
      />
      {open && (
        <BatchSheet
          fullName={fullName}
          busy={busy}
          canGenerate={!unconfirmed && canGenerate}
          onClose={() => setOpen(false)}
          onGenerate={() => void submit()}
          summary={
            <>
              {error && (
                <p className="w-full text-sm text-destructive" role="alert">
                  {error}
                  {unconfirmed && (
                    <Link
                      to={{ pathname: batchPath(fullName), search }}
                      className="mt-2 block text-foreground underline"
                    >
                      View Batch History
                    </Link>
                  )}
                </p>
              )}
              <span className="text-sm text-muted-foreground">
                {validCandidateCounts(counts)
                  ? `${counts.easy + counts.medium + counts.hard} Candidates`
                  : "Set Candidate Counts"}
              </span>
            </>
          }
        >
          <BatchUnitPicker unit={unit} disabled={busy} onChange={setUnit} />
          <fieldset className="m-0 min-w-0 border-0 p-0" aria-label="Candidates">
            <legend className="mb-4 flex items-center gap-1.5 text-sm font-medium">
              Candidates
              <InfoTooltip label={features ? `${TOTAL} ${FEATURE_TIERS}` : TOTAL} />
            </legend>
            <div className="grid grid-cols-3 gap-3">
              {(
                [
                  { tier: "easy", label: "Easy" },
                  { tier: "medium", label: "Medium" },
                  { tier: "hard", label: "Hard" },
                ] as const
              ).map(({ tier, label }) => (
                <label key={tier} htmlFor={`batch-${tier}`} className={fieldStyles}>
                  {label}
                  <Input
                    id={`batch-${tier}`}
                    aria-label={`${label} Candidates`}
                    type="number"
                    min="0"
                    max={MAX_CANDIDATES_PER_RUN}
                    step="1"
                    required
                    value={Number.isNaN(counts[tier]) ? "" : counts[tier]}
                    disabled={busy}
                    onChange={(event) =>
                      setCounts((current) => ({
                        ...current,
                        [tier]: event.target.valueAsNumber,
                      }))
                    }
                  />
                </label>
              ))}
            </div>
          </fieldset>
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
            ) : coverage && !covered(coverage) ? (
              <SetupCallout
                coverage={coverage}
                action="generate tasks"
                hint="Add a shared model API key to generate tasks. Private subscriptions are for evaluations only."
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
        </BatchSheet>
      )}
    </>
  );
}
