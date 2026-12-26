import { useId, useRef, useState } from "react";
import { Link } from "react-router";
import {
  VALIDATION_BATCH_LIMIT,
  VALIDATION_CALLS_PER_PR,
  validationModelVendor,
} from "../../../../src/code-review/validation/contracts";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "../primitives/Dialog";
import { InfoTooltip } from "../primitives/tooltip";
import { Button, fieldStyles, Input, Notice } from "../primitives/ui";
import { ModelField } from "./ModelField";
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
  maxCostUsd: number;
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
  const capId = useId();
  const limitRef = useRef<HTMLInputElement>(null);
  const { options, error: modelsError } = useReviewModels();
  const [reviewers, setReviewers] = useState<Reviewers>([emptyModel, emptyModel, emptyModel]);
  const [limit, setLimit] = useState("10");
  const [cap, setCap] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const keys = hostedReviewKeys(options?.keys ?? []);
  const models =
    options?.models.filter(
      (model) => isReviewTextModel(model) && !!validationModelVendor(model.id),
    ) ?? [];
  const vendors = reviewers.map(({ model }) => validationModelVendor(model));
  const distinct = vendors.every(Boolean) && new Set(vendors).size === reviewers.length;
  const maxCostUsd = Number(cap);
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
          if (!busy && distinct && confirmed && maxCostUsd > 0)
            start({ scanLimit: Number(limit), reviewers, maxCostUsd, confirmModelAccess: true });
        }}
      >
        <DialogBody>
          {(error || modelsError) && <Notice>{error || modelsError}</Notice>}
          <fieldset disabled={busy} className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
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
              <label htmlFor={capId} className={fieldStyles}>
                <span className="flex items-center gap-1.5">
                  Model Budget (USD)
                  <InfoTooltip label="SelfBench checks the budget before each model request. A request already in progress may take the total over budget." />
                </span>
                <Input
                  id={capId}
                  aria-label="Model Budget (USD)"
                  type="number"
                  min="0.01"
                  step="0.01"
                  required
                  value={cap}
                  onChange={(e) => setCap(e.target.value)}
                />
              </label>
            </div>
            <div className="flex items-center gap-1.5">
              <h3 className="text-sm font-medium">Verification Models</h3>
              <InfoTooltip
                label={`Choose models from three different vendors. They look for additional bugs and check whether each failure would occur after the change but not before (up to ${VALIDATION_CALLS_PER_PR} requests per original pull request). Only pull requests with a critical or severe bug make it to approval.`}
              />
            </div>
            {!options && !modelsError && (
              <p role="status" className="text-sm">
                Loading models…
              </p>
            )}
            {options && !keys.length && (
              <Notice tone="info">
                Add API keys to choose models from three different vendors.
                <Link className="underline underline-offset-4" to="/settings/credentials">
                  Manage Credentials
                </Link>
              </Notice>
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
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1 size-4 shrink-0"
                checked={confirmed}
                onChange={(e) => setConfirmed(e.target.checked)}
              />
              <span>
                I agree to send repository code to these model providers and pay for their requests.
                Charges may exceed the budget if a request is already in progress.
              </span>
            </label>
          </fieldset>
        </DialogBody>
        <DialogFooter>
          <Button size="small" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button
            size="small"
            type="submit"
            variant="primary"
            disabled={busy || !distinct || !confirmed || !(maxCostUsd > 0)}
          >
            {busy ? "Starting…" : "Start Batch"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
