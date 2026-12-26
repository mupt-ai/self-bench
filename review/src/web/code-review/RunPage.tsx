import { useState } from "react";
import { Link } from "react-router";
import { validationBenchJudgeFamily } from "../../../../src/code-review/scoring";
import { validationModelVendor } from "../../../../src/code-review/validation/contracts";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { InfoTooltip } from "../primitives/tooltip";
import {
  Button,
  buttonStyles,
  EmptyState,
  fieldStyles,
  Input,
  Notice,
  PageContent,
  PageHeader,
  Select,
} from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { caseLabel } from "./CaseRow";
import { useCodeReview } from "./CodeReviewLayout";
import { ModelField } from "./ModelField";
import { isCurrentReview } from "./protocol";
import { emptyModel, hostedReviewKeys, isReviewTextModel, useReviewModels } from "./review-models";
import { type RunJob, useReviewRunJobs } from "./useReviewRunJobs";

export function CodeReviewRunPage() {
  const { label, pages } = useEvaluationScope();
  const { base, data, error, busy, reload } = useCodeReview();
  const {
    jobs,
    error: statusError,
    starting,
    startError,
    rejection,
    start,
    retry,
  } = useReviewRunJobs(base, reload);
  useDocumentTitle(`Run · ${label} · Code Review · SelfBench`);
  const { options, error: modelsError } = useReviewModels();
  const [caseId, setCaseId] = useState("");
  const [reviewer, setReviewer] = useState(emptyModel);
  const [anthropic, setAnthropic] = useState(emptyModel);
  const [openai, setOpenai] = useState(emptyModel);
  const [budget, setBudget] = useState("1.00");
  const [confirmed, setConfirmed] = useState(false);
  const latest = jobs?.[0];
  const active = jobs?.some((job) => job.status === "queued" || job.status === "running") ?? false;
  const approved = data?.cases.filter((each) => each.state === "accepted" && isCurrentReview(each));
  const selected = approved?.find((each) => each.id === caseId) ?? approved?.[0];
  const problem = error || modelsError;
  const keys = hostedReviewKeys(options?.keys ?? []);
  const models =
    options?.models.filter(
      (model) => isReviewTextModel(model) && !!validationModelVendor(model.id),
    ) ?? [];
  const maxCostUsd = Number(budget);
  const ready =
    !!selected &&
    !!reviewer.model &&
    !!anthropic.model &&
    !!openai.model &&
    confirmed &&
    validRunBudget(budget) &&
    !!jobs &&
    !active &&
    !starting &&
    !startError &&
    !statusError;
  async function run() {
    if (!ready || busy) return;
    try {
      await start({
        caseId: selected.id,
        reviewer,
        novelJudges: [anthropic, openai],
        maxCostUsd,
        confirmSpend: true,
      });
    } finally {
      setConfirmed(false);
    }
  }
  return (
    <PageContent className="space-y-6 pb-12">
      <PageHeader
        title="Run"
        description="Review an approved pull request as it stood just before merge. The reviewer sees the code and diff, not the known bugs or later fixes."
      />
      {problem && <Notice>{problem}</Notice>}
      {rejection && <Notice>Review was not started: {rejection}</Notice>}
      {statusError && (
        <Notice>
          Could not check review status: {statusError}. Retrying; the review may still be running.
        </Notice>
      )}
      {startError && (
        <Notice>
          Could not confirm that the review started: {startError}. Retry uses the same request ID to
          avoid starting a second review.{" "}
          <Button type="button" size="small" onClick={() => void retry()} disabled={starting}>
            Retry Start
          </Button>
        </Notice>
      )}
      {!jobs && !statusError && <p role="status">Checking review status…</p>}
      {latest?.status === "completed" && (
        <Notice tone="success">
          Review finished.
          <Link to={`${pages}/results`}>View Results</Link>
        </Notice>
      )}
      {latest?.status === "failed" && <FailedReviewNotice job={latest} />}
      {(starting || active) && (
        <Notice tone="info">
          {starting
            ? "Starting review…"
            : latest?.status === "queued"
              ? "Review queued…"
              : "Reviewing and scoring the comments…"}{" "}
          You can leave this page and return to check progress.
        </Notice>
      )}
      {active || starting ? null : !approved ? (
        !problem && <p role="status">Loading tasks…</p>
      ) : !selected ? (
        <EmptyState
          title="No Approved Tasks"
          action={
            <Link className={buttonStyles.primary} to={pages}>
              Open Dataset
            </Link>
          }
        >
          Generate a batch and approve a task before running a review.
        </EmptyState>
      ) : !options ? (
        !problem && <p role="status">Loading models…</p>
      ) : !keys.length ? (
        <EmptyState
          title="No Model API Keys"
          action={
            <Link className={buttonStyles.primary} to="/settings/credentials">
              Manage Credentials
            </Link>
          }
        >
          Add a model API key for the reviewer and keys that can run Claude and OpenAI models for
          the two judges.
        </EmptyState>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void run();
          }}
        >
          <fieldset
            disabled={!!busy || starting || active || !jobs || !!statusError || !!startError}
            aria-label="Run Review"
            className="panel space-y-5 p-4"
          >
            <label htmlFor="review-task" className={fieldStyles}>
              Task
              <Select
                id="review-task"
                aria-label="Task"
                value={selected.id}
                onChange={(e) => setCaseId(e.target.value)}
              >
                {approved.map((each) => (
                  <option key={each.id} value={each.id}>
                    {caseLabel(each)}
                  </option>
                ))}
              </Select>
            </label>
            <ModelField
              name="Reviewer"
              keys={keys}
              models={models}
              value={reviewer}
              onChange={setReviewer}
            />
            <div className="space-y-3 border-t border-border pt-4">
              <div className="flex items-center gap-1.5">
                <h2 className="font-medium">Judges</h2>
                <InfoTooltip label="The first judge matches comments to known bugs. Both judges separately check any unmatched comment against the code. A new bug only counts if both agree it’s real." />
              </div>
              <ModelField
                name="Claude Judge"
                keys={keys}
                models={models.filter(({ id }) => validationBenchJudgeFamily(id) === "anthropic")}
                value={anthropic}
                onChange={setAnthropic}
              />
              <ModelField
                name="OpenAI Judge"
                keys={keys}
                models={models.filter(({ id }) => validationBenchJudgeFamily(id) === "openai")}
                value={openai}
                onChange={setOpenai}
              />
            </div>
            <label htmlFor="run-budget" className={fieldStyles}>
              <span className="flex items-center gap-1.5">
                Soft Run Budget (USD)
                <InfoTooltip label="SelfBench checks the total cost before each request. One request already in progress may exceed this budget. If the cost cannot be measured, later requests stop." />
              </span>
              <Input
                id="run-budget"
                aria-label="Soft Run Budget (USD)"
                type="number"
                min="0"
                max="1000000"
                step="any"
                required
                value={budget}
                onChange={(e) => setBudget(e.target.value)}
              />
            </label>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
              <label className="flex min-w-0 flex-1 items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-1 size-4 shrink-0"
                  checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                />
                <span>
                  I agree to send repository code to these providers and pay for the review and
                  judging requests. One request already in progress may exceed the soft run budget.
                </span>
              </label>
              <span className="flex items-center gap-2">
                <Button type="submit" variant="primary" size="small" disabled={!ready || !!busy}>
                  {starting ? "Starting…" : active ? "Reviewing…" : "Run Review"}
                </Button>
                <InfoTooltip label="A run can make up to 13 model requests. SelfBench checks workspace spend limits before each request." />
              </span>
            </div>
          </fieldset>
        </form>
      )}
    </PageContent>
  );
}

export function validRunBudget(value: string): boolean {
  const amount = Number(value);
  return value.trim() !== "" && Number.isFinite(amount) && amount > 0 && amount <= 1_000_000;
}

export function FailedReviewNotice({ job }: { job: RunJob }) {
  const cost = (value: number) => `$${value.toFixed(4)}`;
  return (
    <Notice>
      Review failed. {job.error || "The review could not be completed."}{" "}
      {typeof job.totalCostUsd === "number" ? (
        <>Total run cost: {cost(job.totalCostUsd)}.</>
      ) : (
        <>
          Total run cost: Unknown.
          {typeof job.knownCostUsd === "number" && (
            <> Known measured subtotal: {cost(job.knownCostUsd)}; additional charges may apply.</>
          )}
        </>
      )}
    </Notice>
  );
}
