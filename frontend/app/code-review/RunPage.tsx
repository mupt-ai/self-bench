import { useState } from "react";
import { Link, Navigate } from "react-router";
import { validationBenchJudgeFamily } from "../../../src/code-review/scoring";
import { validationModelVendor } from "../../../src/code-review/validation/contracts";
import { InfoTooltip } from "../../shared/ui/tooltip";
import {
  Button,
  buttonStyles,
  EmptyState,
  Notice,
  PageContent,
  PageHeader,
} from "../../shared/ui/ui";
import { CredentialEditor } from "../credentials/CredentialEditor";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { ExecutionPanel } from "../run/RunExecution";
import { ModelsPanel, RunGrid } from "../run/RunModelsPanel";
import { RunTaskPicker, usePickedTasks } from "../run/RunTaskPicker";
import { useDocumentTitle } from "../session";
import { caseLabel } from "./CaseRow";
import { useCodeReview } from "./CodeReviewLayout";
import { AddReviewKey, ModelField } from "./ModelField";
import { isCurrentReview } from "./protocol";
import { emptyModel, hostedReviewKeys, isReviewTextModel, useReviewModels } from "./review-models";
import { useReviewRunJobs } from "./useReviewRunJobs";

export function CodeReviewRunPage() {
  const scope = useEvaluationScope();
  const { label, pages } = scope;
  const { base, data, error, busy, reload } = useCodeReview();
  const {
    jobs,
    error: statusError,
    starting,
    confirmed,
    startError,
    rejection,
    start,
    retry,
  } = useReviewRunJobs(base, reload);
  useDocumentTitle(`Run · ${label} · Code Review · SelfBench`);
  const { options, error: modelsError, editor, addKey } = useReviewModels();

  const [reviewer, setReviewer] = useState(emptyModel);
  const [anthropic, setAnthropic] = useState(emptyModel);
  const [openai, setOpenai] = useState(emptyModel);
  const active = jobs?.some((job) => job.status === "queued" || job.status === "running") ?? false;
  const approved = data?.cases.filter((each) => each.state === "accepted" && isCurrentReview(each));
  const available = (approved ?? []).map(({ id }) => ({ runId: label, taskId: id }));
  const { picked: selected, onChange } = usePickedTasks(available);
  const disabled = !!busy || starting || !!startError;
  const problem = error || modelsError;
  const keys = hostedReviewKeys(options?.keys ?? []);
  const models =
    options?.models.filter(
      (model) => isReviewTextModel(model) && !!validationModelVendor(model.id),
    ) ?? [];
  const ready =
    selected.length > 0 &&
    [reviewer, anthropic, openai].every((row) => row.model && row.credentialId) &&
    !!jobs &&
    !active &&
    !starting &&
    !startError &&
    !statusError;
  if (confirmed) return <Navigate to={`${pages}/results`} />;
  async function run() {
    const [first, ...rest] = selected;
    if (!ready || busy || !first) return;
    await start({
      caseId: first.taskId,
      ...(rest.length && { additionalCaseIds: rest.map((t) => t.taskId) }),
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
        description="Evaluate a reviewer against your accepted tasks."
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
        {active && (
          <Notice tone="info">
            A review is in progress. <Link to={`${pages}/results`}>View Live Results</Link>
          </Notice>
        )}
        <RunTaskPicker
          scope={scope}
          availableTasks={available}
          picked={selected}
          tasksReady={!!approved}
          disabled={disabled}
          taskLabels={new Map(approved?.map((task) => [task.id, caseLabel(task)]))}
          onChange={onChange}
        />
        {!approved ? (
          !problem && <p role="status">Loading tasks…</p>
        ) : !approved.length ? (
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
          <RunGrid>
            <ModelsPanel disabled={disabled} action={addKey && <AddReviewKey onAdd={addKey} />}>
              <div className="space-y-4 p-4">
                {" "}
                <ModelField
                  name="Reviewer"
                  keys={keys}
                  models={models}
                  value={reviewer}
                  onChange={setReviewer}
                />
                <div className="flex items-center gap-1.5 text-sm">
                  <span className="text-muted-foreground">Harness</span> Read-Only Review{" "}
                  <InfoTooltip label="The reviewer receives the diff and can read, list, or search the repository snapshot up to three times." />
                </div>
                <div className="space-y-3 border-t border-border pt-4">
                  <div className="flex items-center gap-1.5">
                    <h2 className="font-medium">Judges</h2>
                    <InfoTooltip label="The first judge matches comments to known bugs. Both judges separately check any unmatched comment against the code. A new bug only counts if both agree it’s real." />
                  </div>
                  <ModelField
                    name="Claude Judge"
                    keys={keys}
                    models={models.filter(
                      ({ id }) => validationBenchJudgeFamily(id) === "anthropic",
                    )}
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
              </div>
            </ModelsPanel>
            <ExecutionPanel
              pages={pages}
              tasks={selected.length}
              pairs={reviewer.model ? 1 : 0}
              trials={reviewer.model ? selected.length : 0}
              busy={starting}
              ready={ready && !disabled}
              onSubmit={() => void run()}
              hint="Tasks run sequentially. Providers receive repository code and may charge for up to 13 requests per task. SelfBench checks workspace spend limits before each request."
            >
              <div className="flex justify-between p-4 text-sm">
                <span className="text-muted-foreground">Max Requests</span>
                {selected.length * 13}
              </div>
            </ExecutionPanel>
          </RunGrid>
        )}
      </div>
    </PageContent>
  );
}
