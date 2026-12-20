import React from "react";
import { useNavigate, useSearchParams } from "react-router";
import type { EvaluationSandboxChoice } from "../../../../src/contracts/evaluation";
import { evaluationTaskKey } from "../../../../src/contracts/evaluation";
import type { CatalogModel } from "../../../../src/gateway/catalog";
import type { JudgeNeeds } from "../../../../src/harnesses/harbor/host-variables";
import { type EvaluationOptions, evaluationRequest, evaluationRequestId } from "../evaluation/api";
import { RunMissing } from "../evaluation/RunMissing";
import { type EvaluationScope, useEvaluationScope } from "../evaluation/useEvaluationScope";
import { Notice, PageContent, PageHeader } from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { covered } from "../setup/readiness";
import { useOrgCredentials } from "../setup/SetupStatus";
import { useOrg } from "../shell/SiteLayout";
import { ablationPick } from "./RepoAblations";
import { ResourceWarnings } from "./ResourceWarnings";
import {
  RunBlockerNotice,
  type RunDraft,
  RunExecution,
  RunSetupCallout,
  runBlocker,
} from "./RunExecution";
import { judgeCredentials, RunJudgePanel } from "./RunJudgePanel";
import { RunModelsPanel } from "./RunModelsPanel";
import { RunSubmitted } from "./RunSubmitted";
import { RunTaskPicker } from "./RunTaskPicker";
import {
  type RunBatchReceipt,
  resumeRunBatch,
  submitRunBatch,
  UnsavedRunBatchError,
} from "./run-batch-submission";
import { restoreRunDraft, withDefaultSandbox } from "./run-draft";
import { harnessesProblem } from "./run-harnesses";
import { runModels as offered, runCoverage, runCredentials, selectionReady } from "./run-readiness";
import { useHarnessChoices } from "./useHarnessChoices";

type RunState = { draft: RunDraft; submitted: boolean; sandboxDefaultPending?: boolean };

/**
 * A repository's or benchmark's Run page: models and harnesses against the tasks picked from its
 * dataset, with a credential for their LLM judge when they have one.
 */
export function RunPage() {
  const scope = useEvaluationScope();
  return <RunContent key={scope.url} scope={scope} />;
}
function RunContent({ scope }: { scope: EvaluationScope }) {
  const { url, pages, label } = scope;
  const { org } = useOrg();
  useDocumentTitle(`Run · ${label}`);
  const [search, setSearch] = useSearchParams();
  const navigate = useNavigate();
  const key = `selfbench-run:${url}`;
  const [state, setState] = React.useState<RunState>(() => {
    let saved: string | null = null;
    try {
      saved = sessionStorage.getItem(key);
    } catch {}
    return restoreRunDraft(saved, search.get("tasks"));
  });
  const [models, setModels] = React.useState<CatalogModel[]>([]);
  const [sandboxes, setSandboxes] = React.useState<EvaluationSandboxChoice[]>([]);
  const [credentials, credentialsError] = useOrgCredentials(org.login, true);
  const [managed, setManaged] = React.useState<{ models: boolean; sandbox: boolean }>();
  const [availableTasks, setAvailableTasks] = React.useState<EvaluationOptions["tasks"]>([]);
  const [judge, setJudge] = React.useState<JudgeNeeds>();
  const [error, setError] = React.useState("");
  const [warnings, setWarnings] = React.useState<string[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [tasksReady, setTasksReady] = React.useState(false);
  const { draft } = state;
  React.useEffect(() => {
    try {
      sessionStorage.setItem(key, JSON.stringify(state));
      if (search.has("tasks")) setSearch({}, { replace: true });
    } catch {}
  }, [key, state, search, setSearch]);
  React.useEffect(() => {
    let disposed = false;
    setTasksReady(false);
    evaluationRequest<{
      models: CatalogModel[];
      sandboxes: EvaluationSandboxChoice[];
      managed?: { models: boolean; sandbox: boolean };
    }>(`${url}/catalog`).then(
      (result) => {
        if (!disposed) {
          setModels(result.models);
          setSandboxes(result.sandboxes);
          setManaged(result.managed ?? { models: false, sandbox: false });
          setState((current) => {
            if (!current.sandboxDefaultPending || current.submitted) return current;
            return {
              ...current,
              sandboxDefaultPending: false,
              draft: withDefaultSandbox(current.draft, result.managed?.sandbox, result.sandboxes),
            };
          });
        }
      },
      (cause) => {
        if (!disposed) setError(cause.message);
      },
    );
    evaluationRequest<EvaluationOptions>(`${url}/options`).then(
      (result) => {
        if (!disposed) {
          setAvailableTasks(result.tasks);
          setJudge(result.judge);
          setState((current) => {
            if (current.submitted) return current;
            const available = new Set(
              result.tasks.map((task) => evaluationTaskKey(task.runId, task.taskId)),
            );
            const selectedTasks = current.draft.tasks.filter((task) =>
              available.has(evaluationTaskKey(task.runId, task.taskId)),
            );
            const tasks =
              selectedTasks.length || current.draft.tasks.length
                ? selectedTasks
                : result.tasks.map(({ runId, taskId }) => ({ runId, taskId }));
            return { ...current, draft: { ...current.draft, tasks } };
          });
          setTasksReady(true);
        }
      },
      (cause) => {
        if (!disposed) {
          setTasksReady(true);
          setError(cause.message);
        }
      },
    );
    return () => {
      disposed = true;
    };
  }, [url]);
  const availableCredentials = runCredentials(credentials, managed?.models);
  const offering = managed?.sandbox ? ["managed" as const, ...sandboxes] : sandboxes;
  const runModels = offered(models, availableCredentials);
  const selected = draft.models.filter((model) => model.harnesses.length > 0);
  const pairs = selected.reduce((count, model) => count + model.harnesses.length, 0);
  // Tasks graded by an LLM need a credential for it, which the run fills their judge variables from.
  const judgeReady =
    !judge?.variables.length ||
    judgeCredentials(credentials ?? []).some((entry) => entry.id === draft.judgeCredentialId);
  const choices = useHarnessChoices(org.login, scope.repo, runModels, availableCredentials);
  const picks = harnessesProblem(draft, choices);
  const ready =
    tasksReady &&
    draft.tasks.length > 0 &&
    judgeReady &&
    !picks &&
    selectionReady({
      draft,
      models: runModels,
      credentials: availableCredentials,
      sandboxes: offering,
    });
  const coverage =
    credentials && managed && !state.submitted && runCoverage(credentials, managed, offering);
  const blocker =
    !judgeReady && tasksReady && !state.submitted
      ? "Select a judge credential to continue."
      : picks && !state.submitted
        ? picks
        : runBlocker({ draft, ready, submitted: state.submitted, tasksReady, pairs });
  const finish = (result: RunBatchReceipt) => {
    if (result.submissionError) return setError(result.submissionError);
    sessionStorage.removeItem(key);
    if (result.resourceWarnings?.length) setWarnings(result.resourceWarnings);
    else void navigate(`${pages}/results`);
  };
  const submit = async (missingOnly = false) => {
    if (busy || (!state.submitted && !ready)) return;
    setBusy(true);
    setError("");
    const frozen = state.submitted
      ? draft
      : {
          ...draft,
          models: selected,
          skipCompleted: missingOnly,
        };
    const pending = { draft: frozen, submitted: true };
    setState(pending);
    try {
      sessionStorage.setItem(key, JSON.stringify(pending));
    } catch {}
    try {
      finish(await submitRunBatch(url, frozen));
    } catch (cause) {
      if (cause instanceof UnsavedRunBatchError) setState({ draft: frozen, submitted: false });
      setError(
        cause instanceof Error
          ? cause.message
          : "Submission not confirmed. Retry uses the same ID.",
      );
    } finally {
      setBusy(false);
    }
  };
  const resume = async () => {
    setBusy(true);
    setError("");
    try {
      finish(await resumeRunBatch(url, draft.id));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not resume submission");
    } finally {
      setBusy(false);
    }
  };
  return (
    <PageContent>
      <PageHeader
        className="mb-6"
        title="Run"
        description={
          scope.kind !== "benchmark"
            ? "Compare models and harnesses against your accepted tasks."
            : `Compare models and harnesses on ${label} from Harbor's registry.`
        }
      />
      {tasksReady && !state.submitted && (
        <RunMissing url={url} pages={pages} tasks={availableTasks} />
      )}
      {state.submitted && (
        <RunSubmitted
          pages={pages}
          busy={busy}
          onResume={() => void resume()}
          onNew={() => {
            setState({ submitted: false, draft: { ...draft, id: evaluationRequestId() } });
            setError("");
            setWarnings([]);
          }}
        />
      )}
      {(error || credentialsError) && <Notice className="mb-5">{error || credentialsError}</Notice>}
      <ResourceWarnings warnings={warnings} onContinue={() => void navigate(`${pages}/results`)} />
      {coverage && !covered(coverage) ? (
        <RunSetupCallout coverage={coverage} />
      ) : (
        blocker && <RunBlockerNotice>{blocker}</RunBlockerNotice>
      )}
      <RunTaskPicker
        scope={scope}
        availableTasks={availableTasks}
        picked={draft.tasks}
        tasksReady={tasksReady}
        onChange={(tasks) =>
          setState((current) => ({ ...current, draft: { ...current.draft, tasks } }))
        }
        disabled={busy || state.submitted}
        // A benchmark or a group has no repo ablations, so the line shows for a repository alone.
        ablations={ablationPick(draft, choices.environments, (update) =>
          setState((current) => ({ ...current, draft: update(current.draft) })),
        )}
      />
      {judge?.variables.length ? (
        <RunJudgePanel
          pages={pages}
          needs={judge}
          credentials={credentials ?? []}
          value={draft.judgeCredentialId}
          onChange={(judgeCredentialId) =>
            setState((current) => ({ ...current, draft: { ...current.draft, judgeCredentialId } }))
          }
          disabled={busy || state.submitted}
        />
      ) : null}
      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_18rem]">
        <RunModelsPanel
          models={runModels}
          credentials={availableCredentials}
          draft={draft}
          saved={choices.saved}
          disabled={busy || state.submitted}
          onChange={(value) => setState({ ...state, draft: value, submitted: false })}
        />
        <RunExecution
          pages={pages}
          draft={draft}
          credentials={availableCredentials}
          sandboxes={offering}
          submitted={state.submitted}
          busy={busy}
          ready={ready}
          pairs={pairs}
          onChange={(value) => setState({ ...state, draft: value, sandboxDefaultPending: false })}
          onSubmit={() => void submit()}
          onRunMissing={() => void submit(true)}
        />
      </div>
    </PageContent>
  );
}
