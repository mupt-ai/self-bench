import { CircleAlert, KeyRound, Play, SkipForward } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { harborEnvironmentLabels } from "../../../src/contracts/config/providers";
import type { EvaluationSandboxChoice } from "../../../src/contracts/evaluation";
import type { CredentialInfo } from "../../../src/db/credentials";
import type { RunBatchSelection } from "../../../src/evaluation/batches/create";
import { cn } from "../../shared/ui/cn";
import { InfoTooltip } from "../../shared/ui/tooltip";
import { Button, buttonStyles, fieldStyles, Notice, Select } from "../../shared/ui/ui";
import type { Coverage } from "../setup/readiness";
import { SetupCallout } from "../setup/SetupCallout";
import { sandboxCredentialFor } from "./run-draft";

/**
 * What the Run page edits: the tasks, models, and sandbox, the LLM judge's credential, and the
 * workspace's saved harnesses and the repository's repo variants picked to run beside them.
 */
export type RunDraft = Omit<RunBatchSelection, "conditions"> & {
  tasks: { runId: string; taskId: string }[];
  judgeCredentialId?: string;
};

/** Why the batch can't run yet, for the notice above the task picker. Nothing while
 * the accepted tasks are still loading or once the request is submitted. */
export function runBlocker({
  draft,
  ready,
  submitted,
  tasksReady,
  pairs,
}: {
  draft: RunDraft;
  ready: boolean;
  submitted: boolean;
  tasksReady: boolean;
  pairs: number;
}): string | undefined {
  if (ready || submitted || !tasksReady) return undefined;
  if (!draft.tasks.length) return "Select at least one task to continue.";
  if (!pairs) return "Add a model to continue.";
  if (!draft.sandboxCredentialId) return "Select a sandbox credential to continue.";
  return "Check the credentials and harness for each model.";
}

export function RunBlockerNotice({ children }: { children: ReactNode }) {
  return (
    <Notice tone="info" className="mb-5 justify-start gap-2.5 py-2.5">
      <CircleAlert className="size-4 shrink-0 text-warning" aria-hidden="true" />
      {children}
    </Notice>
  );
}

/** Run with no model or sandbox to run on: what is missing, and the setup popup. */
export function RunSetupCallout({ coverage }: { coverage: Coverage }) {
  return (
    <SetupCallout
      className="mb-5"
      coverage={coverage}
      action="run evaluations"
      hint="A ChatGPT or Claude sign-in, or any model API key, can run evaluations. Modal, E2B, Daytona, or Vercel runs the tasks."
    />
  );
}

export function RunExecution({
  pages,
  draft,
  credentials,
  sandboxes,
  submitted,
  busy,
  ready,
  pairs,
  onChange,
  onSubmit,
  onRunMissing,
  readOnly = false,
}: {
  pages: string;
  draft: RunDraft;
  credentials: CredentialInfo[];
  sandboxes: (EvaluationSandboxChoice | "managed")[];
  submitted: boolean;
  busy: boolean;
  ready: boolean;
  pairs: number;
  onChange(value: RunDraft): void;
  onSubmit(): void;
  onRunMissing(): void;
  readOnly?: boolean;
}) {
  const variants = (draft.baseline === false ? 0 : 1) + (draft.environments?.length ?? 0);
  return (
    <ExecutionPanel
      pages={pages}
      tasks={draft.tasks.length}
      pairs={pairs}
      trials={pairs * draft.tasks.length * variants}
      submitted={submitted}
      busy={busy}
      ready={ready}
      onSubmit={onSubmit}
      onRunMissing={onRunMissing}
      readOnly={readOnly}
    >
      <RunSandbox
        draft={draft}
        credentials={credentials}
        sandboxes={sandboxes}
        disabled={readOnly || busy || submitted}
        onChange={onChange}
      />
    </ExecutionPanel>
  );
}

export function RunSandbox<D extends Pick<RunDraft, "sandbox" | "sandboxCredentialId">>({
  draft,
  credentials,
  sandboxes,
  disabled,
  onChange,
}: {
  draft: D;
  credentials: CredentialInfo[];
  sandboxes: (EvaluationSandboxChoice | "managed")[];
  disabled: boolean;
  onChange(value: NoInfer<D>): void;
}) {
  return (
    <fieldset
      className="grid min-w-0 gap-4 border-0 p-4 sm:grid-cols-2 xl:grid-cols-1"
      disabled={disabled}
    >
      <label className={fieldStyles} htmlFor="runpage-field-0">
        <span className="flex items-center gap-1.5">
          Sandbox
          <InfoTooltip
            label={[
              sandboxes.includes("managed")
                ? "Managed sandboxes run on SelfBench's platform account. Other sandboxes use your own credential."
                : "Sandboxes run on a credential you store.",
              ...(sandboxes.includes("docker")
                ? ["Docker runs on this deployment's own machines and needs no credential."]
                : []),
              "Model usage follows each model's credential.",
            ].join(" ")}
          />
        </span>
        <Select
          id="runpage-field-0"
          aria-label="Sandbox"
          value={draft.sandbox}
          onChange={(event) => {
            const sandbox = event.target.value as EvaluationSandboxChoice | "managed";
            onChange({ ...draft, sandbox, sandboxCredentialId: sandboxCredentialFor(sandbox) });
          }}
        >
          {sandboxes.map((sandbox) => (
            <option key={sandbox} value={sandbox}>
              {sandbox === "managed" ? "Managed" : harborEnvironmentLabels[sandbox]}
            </option>
          ))}
        </Select>
      </label>
      {draft.sandbox !== "managed" && draft.sandbox !== "docker" && (
        <label className={fieldStyles} htmlFor="runpage-field-1">
          Sandbox Credential
          <Select
            id="runpage-field-1"
            aria-label="Sandbox Credential"
            value={draft.sandboxCredentialId}
            onChange={(event) => onChange({ ...draft, sandboxCredentialId: event.target.value })}
          >
            <option value="" disabled>
              Select Credential
            </option>
            {credentials
              .filter((entry) => entry.kind === draft.sandbox)
              .map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
          </Select>
        </label>
      )}
    </fieldset>
  );
}

export function ExecutionPanel({
  pages,
  tasks,
  pairs,
  trials,
  submitted = false,
  busy,
  ready,
  onSubmit,
  onRunMissing,
  readOnly = false,
  hint,
  children,
  secondary,
}: {
  pages: string;
  tasks: number;
  pairs: number;
  trials: number;
  submitted?: boolean;
  busy: boolean;
  ready: boolean;
  onSubmit(): void;
  onRunMissing?(): void;
  readOnly?: boolean;
  hint?: string;
  children?: ReactNode;
  secondary?: ReactNode;
}) {
  return (
    <aside className="panel min-w-0 xl:sticky xl:top-6">
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <h2 className="text-sm font-medium">Execution</h2>
        {!readOnly && (
          <Link
            className={cn(buttonStyles.secondary, "h-8 px-2.5 text-xs [&>svg]:size-3.5")}
            to={`/settings/credentials?return=${encodeURIComponent(`${pages}/run`)}`}
          >
            <KeyRound aria-hidden="true" />
            Credentials
          </Link>
        )}
      </div>
      {children}
      <div className="border-t border-border p-4">
        <dl className="space-y-2 text-sm">
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">Tasks</dt>
            <dd className="tabular-nums">{tasks}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">Model / Harness Pairs</dt>
            <dd className="tabular-nums">{pairs}</dd>
          </div>
          <div className="mt-3 flex justify-between gap-3 border-t border-border pt-3">
            <dt className="text-muted-foreground">Total Trials</dt>
            <dd className="tabular-nums">{trials}</dd>
          </div>
        </dl>
      </div>
      <div className="grid gap-2 border-t border-border p-4">
        <div className="mb-1 flex items-center gap-1.5 text-sm font-medium">
          <h3>Run</h3>
          <InfoTooltip
            label={
              hint ??
              (submitted
                ? "Retry Submission resubmits these runs with the same ID, so none starts twice."
                : "Run Missing Tasks skips tasks that already have completed results for these model and harness pairs. Run All Tasks runs every selected task.")
            }
          />
        </div>
        {secondary}
        {onRunMissing && (
          <Button
            type="button"
            className="w-full"
            disabled={readOnly || busy || submitted || !ready}
            onClick={onRunMissing}
          >
            <SkipForward className="size-4" aria-hidden="true" />
            Run Missing Tasks
          </Button>
        )}
        <Button
          type="button"
          variant="primary"
          className="w-full"
          disabled={readOnly || busy || (!submitted && !ready)}
          onClick={onSubmit}
        >
          <Play className="size-4" aria-hidden="true" />
          {busy ? "Starting Runs…" : submitted ? "Retry Submission" : "Run All Tasks"}
        </Button>
      </div>
    </aside>
  );
}
