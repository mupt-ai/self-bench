import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { approvedTasks, type Plan } from "../../../src/api/docs-checks";
import { docsPaths } from "../../../src/contracts/docs-checks";
import { hostedSandboxes } from "../../../src/contracts/evaluation";
import type { RunBatchDraft } from "../../../src/evaluation/batches/create";
import { InfoTooltip } from "../../shared/ui/tooltip";
import { Button, fieldStyles, Input, PageContent, PageHeader } from "../../shared/ui/ui";
import { useRepoRuns } from "../evaluation/RepoRuns";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { useGenerationSettings } from "../generation/useGenerationSettings";
import {
  customModel,
  nextModelSelection,
  pickerValue,
  savedCustomModels,
  savedSelection,
} from "../run/model-selection";
import { ExecutionPanel, RunSandbox } from "../run/RunExecution";
import { ModelsPanel, RunGrid } from "../run/RunModelsPanel";
import { RunModelTable } from "../run/RunModelTable";
import { RunTaskPicker, usePickedTasks } from "../run/RunTaskPicker";
import { sandboxCredentialFor } from "../run/run-draft";
import { runCredentials, runModels, selectionReady } from "../run/run-readiness";
import { useOrg } from "../shell/SiteLayout";
import { Actions } from "./Actions";
import { AddDocsTask } from "./AddDocsTask";
import { loadDocs, runCheck } from "./check";
import { useDocsData } from "./DocsLayout";
import { DocsPicker, useDocsPicker } from "./DocsPicker";
import { docsSandboxReady } from "./sandbox-ready";
import { Tasks } from "./Tasks";

function preference(key: string, fallback: string) {
  try {
    return window.localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

export function DocsChecksPage({ adding = false }: { adding?: boolean }) {
  const data = useDocsData();
  return <PageContent>{adding ? <AddDocsTask /> : <Tasks data={data} />}</PageContent>;
}
export function DocsRunPage() {
  const {
    org: { login: org },
  } = useOrg();
  const evaluation = useEvaluationScope();
  const { label: repo, repo: dataset = "", pages } = evaluation;
  const key = `selfbench:docs:${org}:${dataset}`;
  const [modelId] = useState(() => preference(`${key}:model`, ""));
  const [selection, setSelection] = useState<Plan["model"]>();
  const [pr, setPr] = useState("");
  const picker = useDocsPicker(org, repo, pr);
  const { paths } = picker;
  const [actions, setActions] = useState<Plan>();
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const navigate = useNavigate();
  const generation = useGenerationSettings(org, repo);
  const { options } = generation;
  const [sandbox, setSandbox] = useState<RunBatchDraft["sandbox"]>("managed");
  const [sandboxCredentialId, setSandboxCredentialId] = useState("managed-sandbox");
  const [sandboxInitialized, setSandboxInitialized] = useState(false);
  useEffect(() => {
    if (!options || sandboxInitialized) return;
    const initial = options.managed?.sandbox
      ? "managed"
      : options.sandboxes.includes("docker")
        ? "docker"
        : options.sandboxes[0];
    if (initial && ["managed", "docker", "modal", "vercel", "e2b", "daytona"].includes(initial)) {
      const choice = initial as RunBatchDraft["sandbox"];
      setSandbox(choice);
      setSandboxCredentialId(sandboxCredentialFor(choice));
    }
    setSandboxInitialized(true);
  }, [options, sandboxInitialized]);
  const data = useDocsData();
  const { refresh } = useRepoRuns();
  useEffect(() => () => request.current?.abort(), []);
  const credentials = runCredentials(options?.credentials, options?.managed?.models);
  const models = runModels(options?.models ?? [], credentials);
  const offered = [...savedCustomModels(credentials), ...models, customModel];
  const previous = offered.find((item) => item.id === modelId);
  const model: Plan["model"] = selection ??
    (previous &&
      (savedSelection(previous, credentials) ?? nextModelSelection(previous, credentials))) ?? {
      catalogId: "",
      credentialId: "",
      harnesses: [],
    };
  const available = approvedTasks(data.tasks);
  const { picked: tasks, onChange } = usePickedTasks(available);
  const sandboxes: Plan["sandbox"][] = [
    ...(options?.managed?.sandbox ? ["managed" as const] : []),
    ...(["docker", ...hostedSandboxes] as const).filter(
      (item) => options?.sandboxes.includes(item) && (item !== "vercel" || options.vercelImage),
    ),
  ];
  const draft = { sandbox, sandboxCredentialId, models: [model] };
  const valid = selectionReady({ draft, models, credentials, sandboxes });
  const scope = {
    org,
    repo,
    dataset,
    paths,
    sandbox,
    sandboxCredentialId,
    ...(sandbox === "vercel" && options?.vercelImage ? { sandboxImage: options.vercelImage } : {}),
  };
  const sandboxReady = docsSandboxReady(options, sandbox, sandboxCredentialId);
  const billingProblem =
    options?.billing?.configured &&
    !options.billing.eligible &&
    (sandbox === "managed" || model?.credentialId === "managed-model")
      ? "Set up billing to use managed models or sandboxes."
      : undefined;
  const plan =
    valid && tasks.length && sandboxReady && !billingProblem && paths.trim() && !data.error
      ? { ...scope, model, tasks }
      : undefined;
  const busy = !!status;
  const start = async (workflow: boolean) => {
    if (!plan || busy) return;
    setError("");
    const controller = new AbortController();
    request.current = controller;
    try {
      docsPaths(paths);
      if (workflow) {
        setStatus("Checking documentation paths…");
        const docs = await loadDocs(plan);
        if (!controller.signal.aborted) setActions({ ...plan, repo: docs.repo });
        return;
      }
      if (pr && !/^[1-9]\d{0,9}$/.test(pr)) throw new Error("Enter a positive PR number.");
      setStatus("Loading documentation…");
      const result = await runCheck(
        plan,
        pr ? Number(pr) : undefined,
        controller.signal,
        setStatus,
      );
      if (!controller.signal.aborted) {
        refresh(result.id);
        void navigate(`${pages}/results?${new URLSearchParams({ check: result.id })}`);
      }
    } catch (cause) {
      if (!controller.signal.aborted) setError((cause as Error).message);
    } finally {
      setStatus("");
    }
  };
  if (actions)
    return (
      <PageContent className="wrap-anywhere">
        <PageHeader title="Enable GitHub Actions">
          <Button onClick={() => setActions(undefined)}>Back to Run</Button>
        </PageHeader>
        <section className="panel p-5">
          <Actions plan={actions} />
        </section>
      </PageContent>
    );
  return (
    <PageContent>
      <PageHeader
        title="Run"
        className="mb-6"
        description="Compare agent performance with and without docs, or before and after a PR."
      />
      {(error || generation.error || billingProblem || data.error) && (
        <p role="alert" className="mb-5 text-destructive">
          {error || generation.error || billingProblem || data.error}
        </p>
      )}
      {status && <p role="status">{status}</p>}
      <RunTaskPicker
        scope={evaluation}
        availableTasks={available}
        picked={tasks}
        tasksReady={data.loaded}
        disabled={busy}
        onChange={onChange}
      />
      <section className="panel mb-5 grid gap-4 p-4 sm:grid-cols-[minmax(0,2fr)_minmax(8rem,1fr)]">
        <DocsPicker picker={picker} disabled={busy} />
        <label className={fieldStyles} htmlFor="docs-pr">
          <span className="flex items-center gap-1.5">
            PR Number{" "}
            <InfoTooltip label="Enter a PR to compare its docs before and after. Leave blank to compare the default branch’s docs against no docs." />
          </span>
          <Input
            id="docs-pr"
            aria-label="PR Number"
            disabled={busy}
            inputMode="numeric"
            placeholder="Optional"
            value={pr}
            onChange={(e) => setPr(e.target.value.trim())}
          />
        </label>
      </section>
      <RunGrid>
        <ModelsPanel disabled={busy}>
          <RunModelTable
            models={offered}
            credentials={credentials}
            draft={draft}
            onChange={({ models: [next] }) => {
              setSelection(next);
              try {
                localStorage.setItem(`${key}:model`, pickerValue(next));
              } catch {}
            }}
          />
        </ModelsPanel>
        <ExecutionPanel
          pages={pages}
          tasks={tasks.length}
          pairs={model.harnesses.length}
          trials={2 * tasks.length * model.harnesses.length}
          ready={!!plan}
          busy={busy}
          onSubmit={() => void start(false)}
          hint="Run each selected task twice to compare documentation versions."
          secondary={
            <div className="flex items-center gap-1.5">
              {model?.customModel && (
                <InfoTooltip label="GitHub Actions requires a catalog model. You can run this custom model in SelfBench." />
              )}
              <Button
                className="w-full"
                disabled={!plan || busy || !!model?.customModel}
                onClick={() => start(true)}
              >
                Enable GitHub Actions
              </Button>
            </div>
          }
        >
          <RunSandbox
            disabled={busy || !options}
            draft={draft}
            credentials={credentials.filter((c) => c.auth === "api-key")}
            sandboxes={sandboxes}
            onChange={(next) => {
              setSandbox(next.sandbox);
              setSandboxCredentialId(next.sandboxCredentialId);
            }}
          />
        </ExecutionPanel>
      </RunGrid>
    </PageContent>
  );
}
