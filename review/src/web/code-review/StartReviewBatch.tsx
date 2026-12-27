import { useId, useRef, useState } from "react";
import {
  VALIDATION_BATCH_LIMIT,
  VALIDATION_CALLS_PER_PR,
  validationModelVendor,
} from "../../../../src/code-review/validation/contracts";
import { CredentialEditor } from "../credentials/CredentialEditor";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "../primitives/Dialog";
import { InfoTooltip } from "../primitives/tooltip";
import { Button, fieldStyles, Input, Notice } from "../primitives/ui";
import { credentialRunsAll } from "../run/model-selection";
import { AddReviewKey, ModelField } from "./ModelField";
import {
  emptyModel,
  hostedReviewKeys,
  isReviewTextModel,
  type ReviewModel,
  useReviewModels,
} from "./review-models";

const reviewerLabels = ["Reviewer 1", "Reviewer 2", "Reviewer 3"] as const;

type Reviewers = [ReviewModel, ReviewModel, ReviewModel];
export type BatchRequest = {
  scanLimit: number;
  reviewers: Reviewers;
  confirmModelAccess: true;
};

export function StartReviewBatch({
  start,
  close,
  busy,
  error,
}: {
  start: (body: BatchRequest) => void;
  close: () => void;
  busy: boolean;
  error: string;
}) {
  const titleId = useId();
  const limitId = useId();
  const limitRef = useRef<HTMLInputElement>(null);
  const { options, error: modelsError, editor, addKey } = useReviewModels();
  const [reviewers, setReviewers] = useState<Reviewers>([emptyModel, emptyModel, emptyModel]);
  const [limit, setLimit] = useState("10");
  const keys = hostedReviewKeys(options?.keys ?? []);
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
      .filter((model) => keys.some((key) => credentialRunsAll(model, key, ["pi"])))
      .map((model) => validationModelVendor(model.id)),
  );
  if (editor) return <CredentialEditor {...editor} />;
  return (
    <Dialog
      aria-labelledby={titleId}
      initialFocus={limitRef}
      onDismiss={close}
      busy={busy}
      size="large"
    >
      <DialogHeader title="Generate Batch" titleId={titleId} onClose={close} busy={busy} />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && distinct)
            start({ scanLimit: Number(limit), reviewers, confirmModelAccess: true });
        }}
      >
        <DialogBody>
          {(error || modelsError) && <Notice>{error || modelsError}</Notice>}
          <fieldset disabled={busy} className="space-y-4">
            <div className="grid gap-3">
              <label htmlFor={limitId} className={fieldStyles}>
                <span className="flex items-center gap-1.5">
                  Scan Limit
                  <InfoTooltip label="Search the newest merged fixes and reverts for earlier pull requests that introduced bugs. This limits how many follow-up pull requests SelfBench scans, not how many tasks it generates." />
                </span>
                <Input
                  id={limitId}
                  aria-label="Scan Limit"
                  ref={limitRef}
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
                  label={`Choose three different model vendors. A single gateway key can cover all three. Providers receive repository code and may charge for requests. They look for additional bugs and check whether each failure would occur after the change but not before (up to ${VALIDATION_CALLS_PER_PR} requests per original pull request). Only pull requests with a critical or severe bug make it to approval.`}
                />
              </div>
              {addKey && <AddReviewKey onAdd={addKey} />}{" "}
            </div>
            {!options && !modelsError && (
              <p role="status" className="text-sm">
                Loading models…
              </p>
            )}
            {options && availableVendors.size < 3 && (!addKey || keys.length > 0) && (
              <p role="status" className="text-sm text-muted-foreground">
                {addKey
                  ? `Your keys cover ${availableVendors.size} of 3 required model vendors.`
                  : "Ask a workspace admin to add a key that covers the missing models."}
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
        </DialogBody>
        <DialogFooter>
          <Button size="small" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button size="small" type="submit" variant="primary" disabled={busy || !distinct}>
            {busy ? "Starting…" : "Start Batch"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
