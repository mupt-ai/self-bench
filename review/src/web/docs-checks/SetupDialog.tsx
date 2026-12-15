import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { docsPaths } from "../../../../src/contracts/docs-checks";
import { AdvancedFields } from "../generation/GenerationAdvancedFields";
import { generationSelectionProblem } from "../generation/generation-defaults";
import { useGenerationSettings } from "../generation/useGenerationSettings";
import { repoPagePath } from "../paths";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "../primitives/Dialog";
import { ModelPicker } from "../primitives/ModelPicker";
import { InfoTooltip } from "../primitives/tooltip";
import { Button, fieldStyles, Input } from "../primitives/ui";
import { nextModelSelection, savedCustomModels, savedSelection } from "../run/model-selection";
import { runCredentials } from "../run/run-readiness";
import { Actions } from "./Actions";
import { loadDocs, type Plan, runCheck } from "./check";
import { Tasks, useDocsTasks } from "./Tasks";

function preference(key: string, fallback: string) {
  try {
    return window.localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

export function SetupDialog({
  org,
  repo,
  dataset,
  onClose,
}: {
  org: string;
  repo: string;
  dataset: string;
  onClose: () => void;
}) {
  const key = `selfbench:docs:${org}:${dataset}`;
  const [paths, setPaths] = useState(() => preference(`${key}:paths`, "README.md"));
  const [modelId, setModelId] = useState(() => preference(`${key}:model`, ""));
  const [pr, setPr] = useState("");
  const [excluded, setExcluded] = useState<string[]>([]);
  const [actions, setActions] = useState<Plan>();
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const navigate = useNavigate();
  const generation = useGenerationSettings(org, repo);
  const { settings, options, valid } = generation;
  const data = useDocsTasks(org, dataset);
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
  const tasks = data.tasks
    .filter(
      (task) => task.state === "accepted" && !excluded.includes(`${task.runId}/${task.taskId}`),
    )
    .map(({ runId, taskId }) => ({ runId, taskId }));
  const scope = { org, repo, dataset, paths, generation: settings };
  const plan =
    model && tasks.length && valid && paths.trim() && !data.error
      ? { ...scope, model, tasks }
      : undefined;
  const busy = !!status;
  const dismiss = () => {
    if (actions) setActions(undefined);
    else onClose();
  };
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
      await runCheck(plan, pr ? Number(pr) : undefined, controller.signal, setStatus);
      if (!controller.signal.aborted) void navigate(`${repoPagePath(dataset)}/results`);
    } catch (cause) {
      if (!controller.signal.aborted) setError((cause as Error).message);
    } finally {
      setStatus("");
    }
  };
  const problem = options && generationSelectionProblem(settings, options);
  return (
    <Dialog
      initialFocus={input}
      onDismiss={dismiss}
      aria-labelledby="docs-checks-setup"
      size="large"
      className="text-[13px] leading-5 [overflow-wrap:anywhere] [&_h2]:text-balance"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      <DialogHeader
        titleId="docs-checks-setup"
        title={
          actions ? (
            "Enable GitHub Actions"
          ) : (
            <>
              Set Up Docs Checks for <span className="font-mono">{repo}</span>
            </>
          )
        }
        onClose={onClose}
      />
      {actions ? (
        <>
          <DialogBody>
            <Actions plan={actions} />
          </DialogBody>
          <DialogFooter>
            <Button onClick={dismiss}>Back to Setup</Button>
          </DialogFooter>
        </>
      ) : (
        <>
          <DialogBody>
            <label className={fieldStyles} htmlFor="docs-paths">
              <span className="flex items-center gap-1.5">
                Documentation Paths{" "}
                <InfoTooltip label="Separate files or folders with commas. Choose only docs to share with the task author and agents. Up to 64 files, 1 MB total, 64 KB after compression and encoding." />
              </span>
              <Input
                ref={input}
                className="font-mono"
                id="docs-paths"
                aria-label="Documentation Paths"
                value={paths}
                onChange={(e) => setPaths(e.target.value)}
                disabled={busy}
              />
            </label>
            <Tasks
              scope={scope}
              data={data}
              excluded={excluded}
              toggle={(id) =>
                setExcluded((ids) =>
                  ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id],
                )
              }
              disabled={busy}
              valid={valid && !!paths.trim()}
              onBusy={(value) => setStatus(value ? "Creating task…" : "")}
            />
            <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_10rem]">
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
              {data.exists && (
                <Link className="hover:text-brand" to={`${repoPagePath(dataset)}/results`}>
                  View Results
                </Link>
              )}
            </div>
            {(error || generation.error || problem) && (
              <p role="alert" className="text-destructive">
                {error || generation.error || problem}
              </p>
            )}
            {status && <p role="status">{status}</p>}
          </DialogBody>
          <DialogFooter>
            {model?.customModel && (
              <InfoTooltip label="GitHub Actions requires a catalog model. You can run this custom model in SelfBench." />
            )}
            <Button disabled={!plan || busy || !!model?.customModel} onClick={() => start(true)}>
              Enable GitHub Actions
            </Button>
            <Button variant="primary" disabled={!plan || busy} onClick={() => start(false)}>
              Run Check
            </Button>
          </DialogFooter>
        </>
      )}
    </Dialog>
  );
}
