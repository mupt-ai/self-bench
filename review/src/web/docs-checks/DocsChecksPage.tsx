import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { approvedTasks, type Plan } from "../../../../src/api/docs-checks";
import { harborEnvironmentLabels } from "../../../../src/contracts/config/providers";
import { docsPaths } from "../../../../src/contracts/docs-checks";
import type { RunBatchDraft } from "../../../../src/evaluation/batches/create";
import { useRepoRuns } from "../evaluation/RepoRuns";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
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
  Select,
} from "../primitives/ui";
import { nextModelSelection, savedCustomModels, savedSelection } from "../run/model-selection";
import { sandboxCredentialFor } from "../run/run-draft";
import { runCredentials } from "../run/run-readiness";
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

export function DocsChecksPage({
  adding = false,
  batch = false,
}: {
  batch?: boolean;
  adding?: boolean;
}) {
  const data = useDocsData();
  return (
    <PageContent>{adding ? <AddDocsTask manual={!batch} /> : <Tasks data={data} />}</PageContent>
  );
}
export function DocsRunPage() {
  const {
    org: { login: org },
  } = useOrg();
  const { label: repo, repo: dataset = "", pages } = useEvaluationScope();
  const key = `selfbench:docs:${org}:${dataset}`;
  const [modelId, setModelId] = useState(() => preference(`${key}:model`, ""));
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
  useEffect(() => {
    try {
      localStorage.setItem(`${key}:model`, modelId);
    } catch {}
  }, [key, modelId]);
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
    model && tasks.length && sandboxReady && !billingProblem && paths.trim() && !data.error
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
  const fields = (
    <>
      <DocsPicker picker={picker} disabled={busy} />
      <div className="grid gap-4 sm:grid-cols-2">
        <label className={fieldStyles} htmlFor="docs-sandbox">
          Sandbox
          <Select
            id="docs-sandbox"
            aria-label="Sandbox"
            disabled={busy || !options}
            value={sandbox}
            onChange={(event) => {
              const choice = event.target.value as RunBatchDraft["sandbox"];
              setSandbox(choice);
              setSandboxCredentialId(sandboxCredentialFor(choice));
            }}
          >
            {options?.managed?.sandbox && <option value="managed">Managed</option>}
            {options?.sandboxes
              .filter((item) => item !== "vercel" || !!options.vercelImage)
              .filter((item) => item in harborEnvironmentLabels)
              .map((item) => (
                <option value={item} key={item}>
                  {harborEnvironmentLabels[item as keyof typeof harborEnvironmentLabels]}
                </option>
              ))}
          </Select>
        </label>
        {sandbox !== "managed" && sandbox !== "docker" && (
          <label className={fieldStyles} htmlFor="docs-sandbox-credential">
            Sandbox Credential
            <Select
              id="docs-sandbox-credential"
              aria-label="Sandbox Credential"
              disabled={busy}
              value={sandboxCredentialId}
              onChange={(event) => setSandboxCredentialId(event.target.value)}
            >
              <option value="">Select Credential</option>
              {options?.credentials
                .filter((item) => item.kind === sandbox && item.auth === "api-key")
                .map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
            </Select>
          </label>
        )}
      </div>
      {(error || generation.error || billingProblem) && (
        <p role="alert" className="text-destructive">
          {error || generation.error || billingProblem}
        </p>
      )}
      {status && <p role="status">{status}</p>}
    </>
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
