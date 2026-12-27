import { useState } from "react";
import { Link } from "react-router";
import { validationBenchJudgeFamily } from "../../../../src/code-review/scoring";
import { validationModelVendor } from "../../../../src/code-review/validation/contracts";
import { CredentialEditor } from "../credentials/CredentialEditor";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { InfoTooltip } from "../primitives/tooltip";
import {
  Button,
  buttonStyles,
  EmptyState,
  fieldStyles,
  Notice,
  PageContent,
  PageHeader,
  Select,
} from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { caseLabel } from "./CaseRow";
import { useCodeReview } from "./CodeReviewLayout";
import { AddReviewKey, ModelField } from "./ModelField";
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
  const { options, error: modelsError, editor, addKey } = useReviewModels();
  const [caseId, setCaseId] = useState("");
  const [reviewer, setReviewer] = useState(emptyModel);
  const [anthropic, setAnthropic] = useState(emptyModel);
  const [openai, setOpenai] = useState(emptyModel);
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
  const ready =
    !!selected &&
    [reviewer, anthropic, openai].every((row) => row.model && row.credentialId) &&
    !!jobs &&
    !active &&
    !starting &&
    !startError &&
    !statusError;
  async function run() {
    if (!ready || busy) return;
    await start({
      caseId: selected.id,
      reviewer,
      novelJudges: [anthropic, openai],
      confirmSpend: true,
    });
  }
  return (
    <PageContent className="pb-12">
      {editor && <CredentialEditor {...editor} />}
      <PageHeader
        title="Run"
        className="mb-6"
        description="Evaluate a reviewer on an approved pull request."
      />
      <div className="space-y-6">
        {problem && <Notice>{problem}</Notice>}
        {rejection && <Notice>Review was not started: {rejection}</Notice>}
        {statusError && (
          <Notice>
            Could not check review status: {statusError}. Retrying; the review may still be running.
          </Notice>
        )}
        {startError && (
          <Notice>
            Could not confirm that the review started: {startError}. Retry uses the same request ID
            to avoid starting a second review.{" "}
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
          <EmptyState title="No Model API Keys" action={addKey && <AddReviewKey onAdd={addKey} />}>
            {addKey
              ? "One gateway key can cover the reviewer and both judges."
              : "Ask a workspace admin to add a model API key."}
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
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
                {addKey && <AddReviewKey onAdd={addKey} />}
                <span className="flex items-center gap-2">
                  <Button type="submit" variant="primary" size="small" disabled={!ready || !!busy}>
                    {starting ? "Starting…" : active ? "Reviewing…" : "Run Review"}
                  </Button>
                  <InfoTooltip label="The selected providers receive repository code and may charge for up to 13 requests. SelfBench checks workspace spend limits before each request." />
                </span>
              </div>
            </fieldset>
          </form>
        )}
      </div>
    </PageContent>
  );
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
