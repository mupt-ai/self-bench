import { useId, useRef, useState } from "react";
import {
  FIX_SCAN_LIMIT,
  VALIDATION_BATCH_LIMIT,
  VALIDATION_CALLS_PER_PR,
  validationModelVendor,
} from "../../../src/code-review/validation/contracts";
import { requestJson } from "../../shared/api/client";
import { InfoTooltip } from "../../shared/ui/tooltip";
import { fieldStyles, Input } from "../../shared/ui/ui";
import { BatchSheet, GenerateBatchButton } from "../batches/BatchSheet";
import { CredentialEditor } from "../credentials/CredentialEditor";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { AddReviewKey, ModelField, serves } from "./ModelField";
import {
  emptyModel,
  hostedReviewKeys,
  isReviewTextModel,
  type ReviewModel,
  useReviewModels,
} from "./review-models";

const reviewerLabels = ["Reviewer 1", "Reviewer 2", "Reviewer 3"] as const;

type Reviewers = [ReviewModel, ReviewModel, ReviewModel];

/** The Generate Batch button and its sheet: how many pull requests to verify, and with which models. */
export function GenerateReviewBatch({
  base,
  blocked,
  onStarted,
}: {
  /** The repository's Code Review API. */
  base: string;
  /** Why a batch cannot start now. */
  blocked?: string;
  onStarted(): void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <GenerateBatchButton disabled={!!blocked} title={blocked} onClick={() => setOpen(true)} />
      {open && (
        <ReviewBatchSheet
          base={base}
          close={() => setOpen(false)}
          onStarted={() => {
            setOpen(false);
            onStarted();
          }}
        />
      )}
    </>
  );
}

function ReviewBatchSheet({
  base,
  close,
  onStarted,
}: {
  base: string;
  close(): void;
  onStarted(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const posting = useRef(false);
  const { label } = useEvaluationScope();
  const limitId = useId();
  const { options, error: modelsError, editor, addKey } = useReviewModels();
  const [reviewers, setReviewers] = useState<Reviewers>([emptyModel, emptyModel, emptyModel]);
  const [limit, setLimit] = useState("10");
  const keys = [
    ...hostedReviewKeys(options?.keys ?? []),
    ...(options?.accounts.filter((a) => a.subscription === "openai_codex") ?? []),
  ];
  const models =
    options?.models.filter(
      (model) => isReviewTextModel(model) && !!validationModelVendor(model.id),
    ) ?? [];
  const vendors = reviewers.map(({ model }) => validationModelVendor(model));
  const distinct =
    reviewers.every((row) => row.credentialId) &&
    vendors.every(Boolean) &&
    new Set(vendors).size === reviewers.length;
  const availableVendors = new Set(
    models
      .filter((model) => keys.some((key) => serves(model, key)))
      .map((model) => validationModelVendor(model.id)),
  );
  if (editor) return <CredentialEditor {...editor} />;
  return (
    <BatchSheet
      fullName={label}
      busy={busy}
      canGenerate={distinct}
      onClose={close}
      onGenerate={() => {
        if (posting.current || !distinct) return;
        posting.current = true;
        setBusy(true);
        setError("");
        requestJson(`${base}/batches`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ limit: Number(limit), reviewers, confirmModelAccess: true }),
        })
          .then(onStarted, (cause: unknown) =>
            setError(cause instanceof Error ? cause.message : "Could not start the batch."),
          )
          .finally(() => {
            posting.current = false;
            setBusy(false);
          });
      }}
      summary={
        <>
          {(error || modelsError) && (
            <p className="w-full text-sm text-destructive" role="alert">
              {error || modelsError}
            </p>
          )}
          <span className="text-sm text-muted-foreground">{`Verify up to ${limit || 0} ${Number(limit) === 1 ? "PR" : "PRs"}`}</span>
        </>
      }
    >
      <fieldset disabled={busy} className="space-y-4">
        <div className="grid gap-3">
          <label htmlFor={limitId} className={fieldStyles}>
            <span className="flex items-center gap-1.5">
              Pull Requests to Verify
              <InfoTooltip
                label={`SelfBench reads up to ${FIX_SCAN_LIMIT} recently merged fixes and reverts and traces each to the pull request that introduced the bug. It stops once it has found this many. Some won't pass verification, so you may get fewer tasks.`}
              />
            </span>
            <Input
              id={limitId}
              aria-label="Pull Requests to Verify"
              type="number"
              min={1}
              max={VALIDATION_BATCH_LIMIT}
              required
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
            />
          </label>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <h3 className="text-sm font-medium">Verification Models</h3>
            <InfoTooltip
              label={`Choose three different model vendors. Where available, Codex subscriptions use plan allowance for listed OpenAI models. A gateway key can cover all three vendors. Providers receive repository code and may charge for requests. They trace each fix to its original pull request, look for additional bugs, and check whether each failure would occur after the change but not before (up to ${VALIDATION_CALLS_PER_PR} requests to verify each original pull request, plus the tracing). Only pull requests with a critical or severe bug make it to approval.`}
            />
          </div>
          {addKey && <AddReviewKey onAdd={addKey} />}
        </div>
        {!options && !modelsError && (
          <p role="status" className="text-sm">
            Loading models…
          </p>
        )}
        {options && availableVendors.size < 3 && (
          <p role="status" className="text-sm text-muted-foreground">
            Your credentials cover {availableVendors.size} of 3 required model vendors.{" "}
            {options.accounts.some((a) => a.subscription === "openai_codex") &&
              "Codex covers OpenAI only. "}
            {options.accounts.some((a) => a.subscription === "anthropic_claude_code") &&
              "Claude Code subscriptions cannot run verification. "}
            {!addKey && "Ask a workspace admin to add a key for the missing vendors."}
          </p>
        )}
        {keys.length > 0 &&
          reviewerLabels.map((name, index) => (
            <ModelField
              key={name}
              name={name}
              keys={keys}
              models={models.filter(
                (model) =>
                  !vendors.some(
                    (vendor, other) =>
                      other !== index && vendor === validationModelVendor(model.id),
                  ),
              )}
              value={reviewers[index]}
              onChange={(next) =>
                setReviewers(
                  (rows) => rows.map((row, i) => (i === index ? next : row)) as Reviewers,
                )
              }
            />
          ))}
      </fieldset>
    </BatchSheet>
  );
}
