import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { approvedTasks, type Plan } from "../../../../src/api/docs-checks";
import { docsPaths } from "../../../../src/contracts/docs-checks";
import { useRepoRuns } from "../evaluation/RepoRuns";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { AdvancedFields } from "../generation/GenerationAdvancedFields";
import { generationSelectionProblem } from "../generation/generation-defaults";
import { useGenerationSettings } from "../generation/useGenerationSettings";
import { ModelPicker } from "../primitives/ModelPicker";
import { InfoTooltip } from "../primitives/tooltip";
import {
  Button,
  buttonStyles,
  fieldStyles,
  Input,
  PageContent,
  PageHeader,
} from "../primitives/ui";
import { nextModelSelection, savedCustomModels, savedSelection } from "../run/model-selection";
import { runCredentials } from "../run/run-readiness";
import { useOrg } from "../shell/SiteLayout";
import { Actions } from "./Actions";
import { loadDocs, runCheck } from "./check";
import { useDocsData } from "./DocsLayout";
import { Tasks } from "./Tasks";

function preference(key: string, fallback: string) {
  try {
    return window.localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

export function DocsChecksPage({ run = false }: { run?: boolean }) {
  const {
    org: { login: org },
  } = useOrg();
  const { label: repo, repo: dataset = "", pages } = useEvaluationScope();
  const key = `selfbench:docs:${org}:${dataset}`;
  const [paths, setPaths] = useState(() => preference(`${key}:paths`, "README.md"));
  const [modelId, setModelId] = useState(() => preference(`${key}:model`, ""));
  const [pr, setPr] = useState("");
  const [actions, setActions] = useState<Plan>();
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const navigate = useNavigate();
  const generation = useGenerationSettings(org, repo);
  const { settings, options, valid } = generation;
  const data = useDocsData();
  const { refresh } = useRepoRuns();
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    try {
      localStorage.setItem(`${key}:paths`, paths);
      localStorage.setItem(`${key}:model`, modelId);
    } catch {}
  }, [key, paths, modelId]);
  const credentials = runCredentials(options?.credentials, options?.managed?.models);
  const models = [...savedCustomModels(credentials), ...(options?.models ?? [])].flatMap(
    (model) => {
      const selection =
        savedSelection(model, credentials) ?? nextModelSelection(model, credentials);
      return selection?.harnesses.length ? [{ ...model, selection }] : [];
    },
  );
  const model = models.find((item) => item.id === modelId)?.selection;
  const tasks = approvedTasks(data.tasks);
  const scope = { org, repo, dataset, paths, generation: settings };
  const plan =
    model && tasks.length && valid && paths.trim() && !data.error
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
        void navigate(`${pages}/results`);
      }
    } catch (cause) {
      if (!controller.signal.aborted) setError((cause as Error).message);
    } finally {
      setStatus("");
    }
  };
  const problem = options && generationSelectionProblem(settings, options);
  const fields = (
    <>
      {" "}
      <label className={fieldStyles} htmlFor="docs-paths">
        <span className="flex items-center gap-1.5">
          Documentation Paths{" "}
          <InfoTooltip label="Separate files or folders with commas. Choose only docs to share with the task author and agents. Up to 64 files, 1 MB total, 64 KB after compression and encoding." />
        </span>
        <Input
          className="font-mono"
          id="docs-paths"
          aria-label="Documentation Paths"
          value={paths}
          onChange={(e) => setPaths(e.target.value)}
          disabled={busy}
        />
      </label>
      <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
        <details className="min-w-0 open:w-full">
          <summary className="cursor-pointer">Generation Settings</summary>
          <fieldset disabled={busy} className="mt-4 min-w-0">
            <AdvancedFields
              value={settings}
              onChange={generation.setSettings}
              options={options}
              managed={options?.managed ?? { models: false, sandbox: false }}
            />
          </fieldset>
        </details>
      </div>
      {(error || generation.error || problem) && (
        <p role="alert" className="text-destructive">
          {error || generation.error || problem}
        </p>
      )}
      {status && <p role="status">{status}</p>}
    </>
  );
  if (!run)
    return (
      <PageContent>
        <Tasks
          scope={scope}
          data={data}
          disabled={busy}
          valid={valid && !!paths.trim()}
          onBusy={(value) => setStatus(value ? "Creating task…" : "")}
        >
          {fields}
        </Tasks>
      </PageContent>
    );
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
        description="Compare agent performance with and without docs, or before and after a PR."
      />
      <section className="panel space-y-5 p-5" aria-label="Run Check">
        {data.error ? (
          <p role="alert" className="text-destructive">
            {data.error}
          </p>
        ) : !data.loaded ? (
          <p role="status">Loading tasks…</p>
        ) : (
          <div className="flex items-center justify-between gap-3 border-b border-border pb-4">
            <h2 className="text-base font-medium">
              {tasks.length} Accepted {tasks.length === 1 ? "Task" : "Tasks"}
            </h2>
            <Link className={buttonStyles.secondary} to={pages}>
              {data.tasks.length ? "Review Tasks" : "View Dataset"}
            </Link>
          </div>
        )}
        <div className="grid gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(8rem,1fr)]">
          <div className={fieldStyles}>
            <label htmlFor="docs-model">Model</label>
            <ModelPicker
              id="docs-model"
              models={models}
              value={modelId}
              disabled={busy}
              onSelect={(model) => setModelId(model.id)}
            />
          </div>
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
        </div>
        {fields}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
          {model?.customModel && (
            <InfoTooltip label="GitHub Actions requires a catalog model. You can run this custom model in SelfBench." />
          )}
          <Button disabled={!plan || busy || !!model?.customModel} onClick={() => start(true)}>
            Enable GitHub Actions
          </Button>
          <Button variant="primary" disabled={!plan || busy} onClick={() => start(false)}>
            Run Check
          </Button>
        </div>
      </section>
    </PageContent>
  );
}
