import React from "react";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  MAX_SCENARIO_LENGTH,
  MAX_SCENARIO_TITLE_LENGTH,
} from "../../../../src/contracts/task";
import { cn } from "../primitives/cn";
import { Dialog, DialogFooter, DialogHeader } from "../primitives/Dialog";
import { InfoTooltip } from "../primitives/tooltip";
import { Button, controlStyles, fieldStyles, Input, Notice, Select } from "../primitives/ui";
import type { SiteOrg } from "../session";
import { GenerationPanel } from "./GenerationPanel";
import { GenerationSteps } from "./GenerationSteps";
import { addScenario, type ScenarioInput } from "./task-start-api";
import { useGenerationSettings } from "./useGenerationSettings";

/** In a custom benchmark: files to work on, or an app to build from nothing. */
type WorkspaceKind = "files" | "greenfield";

export interface AddScenarioSheetProps {
  org: SiteOrg;
  fullName: string;
  onClose: () => void;
  onComplete: () => void;
  docs?: {
    pathsField: React.ReactNode;
    ready: boolean;
    error: string;
    submit: (
      input: Pick<ScenarioInput, "title" | "difficulty" | "scenario">,
      settings: ReturnType<typeof useGenerationSettings>["settings"],
    ) => Promise<void>;
  };
}

const COPY = {
  docs: {
    heading: "Add Custom Task",
    about:
      "Describe how someone would use this tool in another project. The task author uses your docs as a reference, but the agent only sees them when the check includes docs.",
    titlePlaceholder: "Message Delivery",
    scenarioPlaceholder: "Use the SDK in a new project to send a message and verify delivery.",
  },
  files: {
    heading: "Add Custom Task",
    about:
      "Describe a task an agent should handle, ideally one it got wrong, with any real files from it. The author builds the files the agent starts with, the instruction, and hidden tests that check the outcome.",
    titlePlaceholder: "CSV Import Drops Quoted Rows",
    scenarioPlaceholder:
      'For example: our CSV import silently drops any row whose fields contain a quoted comma, like "Smith, Jane". Attached are the export that loses rows and the stack trace. Asked to fix it, my agent split each line on commas. Fix the parser so every row imports.',
  },
  greenfield: {
    heading: "Add Custom Task",
    about:
      "Describe an app to build from nothing. The author writes its contract and hidden tests that reach it only over HTTP and in a browser, so any stack can pass. Pick the stack per run with a harness.",
    titlePlaceholder: "Team Todo App",
    scenarioPlaceholder:
      "For example: a todo app for small teams. People sign up and log in with email and password, create lists, add and tick off items, and see only their own lists. Everything survives a restart.",
  },
} as const;

export function AddScenarioSheet({
  org,
  fullName,
  onClose,
  onComplete,
  docs,
}: AddScenarioSheetProps) {
  const [kind, setKind] = React.useState<WorkspaceKind>("files");
  const greenfield = kind === "greenfield";
  const copy = COPY[docs ? "docs" : kind];
  const [step, setStep] = React.useState<1 | 2>(1);
  const generation = useGenerationSettings(org.login, fullName);
  const { settings, valid } = generation;
  const [title, setTitle] = React.useState("");
  const [scenario, setScenario] = React.useState("");
  const [difficulty, setDifficulty] = React.useState<ScenarioInput["difficulty"]>("medium");
  const [files, setFiles] = React.useState<File[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const closeButton = React.useRef<HTMLButtonElement>(null);
  const bytes = files.reduce((total, file) => total + file.size, 0);
  const tooLarge = files.length > MAX_ATTACHMENTS || bytes > MAX_ATTACHMENT_BYTES;
  const described =
    title.trim().length > 0 && scenario.trim().length > 0 && !tooLarge && (!docs || docs.ready);

  const difficultyField = (
    <label htmlFor="scenario-difficulty" className={fieldStyles}>
      Difficulty
      <Select
        id="scenario-difficulty"
        value={difficulty}
        disabled={busy}
        onChange={(event) => setDifficulty(event.target.value as ScenarioInput["difficulty"])}
      >
        <option value="easy">Easy</option>
        <option value="medium">Medium</option>
        <option value="hard">Hard</option>
      </Select>
    </label>
  );
  const submit = async () => {
    if (busy || !described || !valid) return;
    setBusy(true);
    setError(null);
    try {
      if (docs) {
        await docs.submit({ title: title.trim(), difficulty, scenario: scenario.trim() }, settings);
        onComplete();
        return;
      }
      const attachments = await Promise.all(
        files.map(async (file) => ({ name: file.name, content: await base64(file) })),
      );
      await addScenario(
        org.login,
        fullName,
        {
          title: title.trim(),
          scenario: scenario.trim(),
          difficulty,
          attachments,
          ...(greenfield ? { greenfield: true } : {}),
        },
        settings,
      );
      onComplete();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };

  return (
    <Dialog
      initialFocus={closeButton}
      onDismiss={onClose}
      onKeyDown={(event) => {
        if (docs && !busy && event.key === "Escape" && !event.defaultPrevented) onClose();
      }}
      busy={busy}
      size="large"
      aria-labelledby="add-scenario-title"
    >
      <section className="flex min-w-0 flex-col" aria-labelledby="add-scenario-title">
        <DialogHeader
          title={copy.heading}
          titleId="add-scenario-title"
          description={<span className="font-mono wrap-anywhere">{fullName}</span>}
          onClose={onClose}
          closeRef={closeButton}
          busy={busy}
        />
        <GenerationSteps step={step} firstStep="Describe Task" />
        <div className="px-4 pb-6 sm:px-6">
          {step === 1 ? (
            <div className="grid gap-4">
              <div
                className={cn(
                  "grid gap-4",
                  docs
                    ? "sm:grid-cols-[minmax(0,1fr)_10rem]"
                    : "sm:grid-cols-[minmax(0,1fr)_16rem]",
                )}
              >
                <label htmlFor="scenario-title" className={fieldStyles}>
                  Title
                  <Input
                    id="scenario-title"
                    maxLength={MAX_SCENARIO_TITLE_LENGTH}
                    placeholder={copy.titlePlaceholder}
                    value={title}
                    disabled={busy}
                    onChange={(event) => setTitle(event.target.value)}
                  />
                </label>
                {docs ? (
                  difficultyField
                ) : (
                  <label htmlFor="scenario-kind" className={fieldStyles}>
                    <span className="flex items-center gap-1.5">
                      Task Kind
                      <InfoTooltip label="Files to Work On: the author writes the files the agent starts with. Greenfield App: the agent builds an app from an empty workspace, in the stack its harness names." />
                    </span>
                    <Select
                      id="scenario-kind"
                      aria-label="Task Kind"
                      value={kind}
                      disabled={busy}
                      onChange={(event) => setKind(event.target.value as WorkspaceKind)}
                    >
                      <option value="files">Files to Work On</option>
                      <option value="greenfield">Greenfield App</option>
                    </Select>
                  </label>
                )}
              </div>
              <label htmlFor="scenario-text" className={fieldStyles}>
                <span className="flex items-center gap-1.5">
                  Description
                  <InfoTooltip label={copy.about} />
                </span>
                <textarea
                  id="scenario-text"
                  aria-label="Description"
                  rows={docs ? 4 : 9}
                  maxLength={docs ? 14000 : MAX_SCENARIO_LENGTH}
                  placeholder={copy.scenarioPlaceholder}
                  className={cn(controlStyles, "h-auto resize-y py-2")}
                  value={scenario}
                  disabled={busy}
                  onChange={(event) => setScenario(event.target.value)}
                />
              </label>
              {docs ? (
                docs.pathsField
              ) : (
                <div className="grid gap-4 sm:grid-cols-[12rem_minmax(0,1fr)]">
                  {difficultyField}
                  <label htmlFor="scenario-files" className={fieldStyles}>
                    <span className="flex items-center gap-1.5">
                      Attachments
                      <InfoTooltip
                        label={`Optional real files from the situation, such as a log, a design, or the emails: up to ${MAX_ATTACHMENTS} files and ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB. Details the task doesn't depend on are replaced with fictional ones.`}
                      />
                    </span>
                    <Input
                      id="scenario-files"
                      aria-label="Attachments"
                      type="file"
                      multiple
                      disabled={busy}
                      className="py-1.5"
                      onChange={(event) => setFiles([...(event.target.files ?? [])])}
                    />
                  </label>
                </div>
              )}
              {tooLarge && (
                <Notice>
                  Attach at most {MAX_ATTACHMENTS} files, {MAX_ATTACHMENT_BYTES / 1024 / 1024} MB in
                  all.
                </Notice>
              )}
            </div>
          ) : (
            <GenerationPanel generation={generation} disabled={busy} />
          )}
          {(error || docs?.error) && <Notice className="mt-4">{error || docs?.error}</Notice>}
        </div>
        <DialogFooter className="sticky bottom-0 justify-end bg-card">
          <div className="flex gap-3">
            {step === 2 && (
              <Button
                variant={docs ? "secondary" : "ghost"}
                disabled={busy}
                onClick={() => setStep(1)}
              >
                Back
              </Button>
            )}
            <Button
              variant="primary"
              disabled={busy || !described || (step === 2 && !valid)}
              onClick={() => (step === 1 ? setStep(2) : void submit())}
            >
              {busy ? "Starting…" : step === 1 ? "Continue" : "Generate Task"}
            </Button>
          </div>
        </DialogFooter>
      </section>
    </Dialog>
  );
}

async function base64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}
