import { Check, X } from "lucide-react";
import React from "react";
import type { CredentialDraft, CredentialInfo } from "../../../../src/db/credentials";
import type { DariLinkBrowserConfig } from "../../../../src/gateway/dari-link/connection";
import { credentialAccess, isSandbox } from "../credentials/credential-presentation";
import { useDariConnect } from "../credentials/DariConnect";
import { evaluationRequest } from "../evaluation/api";
import { cn } from "../primitives/cn";
import { Dialog } from "../primitives/Dialog";
import { Button, iconButtonStyles } from "../primitives/ui";
import { CredentialForm } from "./CredentialForm";
import { covered, setupCoverage } from "./readiness";
import { type Choice, Choices, Status } from "./SetupRows";

/** The model API keys setup offers; the Credentials page adds every other provider's. */
const keys = [
  { id: "openai", title: "OpenAI", detail: "GPT models, billed to your OpenAI account." },
  {
    id: "anthropic",
    title: "Anthropic",
    detail: "Claude models, billed to your Anthropic account.",
  },
  { id: "openrouter", title: "OpenRouter", detail: "Every vendor's models through one key." },
] as const;

const sandboxes = [
  { id: "modal", title: "Modal", detail: "Generates tasks and runs evaluations." },
  { id: "e2b", title: "E2B", detail: "Generates tasks and runs evaluations." },
  { id: "vercel", title: "Vercel", detail: "Generates tasks and runs evaluations." },
  { id: "daytona", title: "Daytona", detail: "Generates tasks and runs evaluations." },
] as const;

/**
 * First-run setup as one popup: add a model API key or connect an AI subscription with Dari,
 * connect a sandbox, then see what the organization can run. Each is the Credentials page's own
 * flow, started inline. API keys need no Dari Link.
 */
export function SetupDialog({
  org,
  credentials,
  canManage,
  dariLink,
  dockerSandbox = false,
  refresh,
  onClose,
}: {
  org: string;
  credentials: CredentialInfo[];
  canManage: boolean;
  /** What Connect with Dari needs; null when this deployment has no Dari Link. */
  dariLink: DariLinkBrowserConfig | null;
  /** The deployment runs sandboxes on its own Docker, so a sandbox credential is optional. */
  dockerSandbox?: boolean;
  refresh(): Promise<void>;
  onClose(): void;
}) {
  const coverage = setupCoverage(credentials, { sandbox: dockerSandbox });
  const hasModel = coverage.evaluate.model;
  const hasSandbox = dockerSandbox || credentials.some((entry) => isSandbox(entry.kind));
  const [step, setStep] = React.useState(() =>
    !canManage ? 2 : !hasModel ? 0 : !coverage.generate.sandbox ? 1 : 2,
  );
  const [open, setOpen] = React.useState<Choice>();
  // Focus lands on the title, so the popup opens without a focus ring on any one control.
  const title = React.useRef<HTMLHeadingElement>(null);
  const url = `/api/orgs/${encodeURIComponent(org)}/credentials`;
  const go = (next: number) => {
    setOpen(undefined);
    setStep(next);
  };
  const connected = async (next: number) => {
    await refresh();
    go(next);
  };
  const save = async (draft: CredentialDraft, next: number) => {
    await evaluationRequest(url, draft);
    await connected(next);
  };
  const connectedTo = (id: Choice) =>
    credentials.find((entry) => entry.kind === id && entry.auth === "api-key");
  const ready = covered(coverage.generate) && covered(coverage.evaluate);
  const heading = [
    {
      title: "Connect Your Models",
      body: dariLink
        ? "Add a model API key, or connect a Claude or ChatGPT plan with Dari, and SelfBench runs its agents on it. Runs are billed to your key, or count against your plan's usage limits."
        : "Add a model API key, and SelfBench runs its agents on it. Runs are billed to your key.",
    },
    {
      title: "Choose Where Tasks Run",
      body: dockerSandbox
        ? "Tasks can build and run in Docker on this deployment's own machines. Connect a cloud sandbox to run them on your own account instead."
        : "Every task builds and runs in a sandbox on your own account.",
    },
    canManage
      ? {
          title: ready ? "You're Set" : "Almost There",
          body: ready
            ? "Connect a repository, generate a batch of tasks from its merged pull requests, then run models against the tasks you accept."
            : "Here is what still needs a connection.",
        }
      : {
          title: "Setup Needs an Admin",
          body: `Only admins can connect credentials. Ask an admin of ${org} to connect ${dariLink ? "a model API key or plan" : "a model API key"}, and a sandbox.`,
        },
  ][step];
  return (
    <Dialog
      initialFocus={title}
      onDismiss={onClose}
      size="large"
      aria-labelledby="setup-title"
      aria-describedby="setup-description"
    >
      <div className="flex items-center gap-4 px-5 pt-5 sm:px-7 sm:pt-6">
        {canManage && (
          <ol className="flex flex-1 gap-1.5" aria-label={`Step ${step + 1} of 3`}>
            {[0, 1, 2].map((index) => (
              <li
                key={index}
                className={cn(
                  "h-1 flex-1 rounded-full",
                  index < step ? "bg-foreground" : index === step ? "bg-brand" : "bg-border",
                )}
              />
            ))}
          </ol>
        )}
        <button
          type="button"
          aria-label="Close"
          className={cn("-my-1 -mr-2 ml-auto", iconButtonStyles)}
          onClick={onClose}
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>
      <div className="px-5 pt-4 pb-6 sm:px-7">
        <h2
          id="setup-title"
          ref={title}
          tabIndex={-1}
          className="text-xl leading-7 font-medium outline-none!"
        >
          {heading.title}
        </h2>
        <p id="setup-description" className="mt-2 max-w-md text-sm text-muted-foreground">
          {heading.body}
        </p>
        <div className="mt-6">
          {step === 0 && (
            <div className="space-y-6">
              <Choices
                items={keys}
                open={open}
                connectedTo={connectedTo}
                onToggle={setOpen}
                render={(id) => <CredentialForm kind={id} onSave={(draft) => save(draft, 1)} />}
              />
              {dariLink && (
                <DariStep
                  org={org}
                  config={dariLink}
                  linked={credentials.filter((entry) => entry.auth === "dari-link")}
                  onConnected={() => connected(1)}
                />
              )}
            </div>
          )}
          {step === 1 && (
            <Choices
              items={sandboxes}
              open={open}
              connectedTo={connectedTo}
              onToggle={setOpen}
              render={(id) => <CredentialForm kind={id} onSave={(draft) => save(draft, 2)} />}
            />
          )}
          {step === 2 && <Status coverage={coverage} plans={!!dariLink} />}
        </div>
      </div>
      <footer className="flex items-center gap-2 border-t border-border bg-card px-5 py-4 sm:px-7">
        {canManage && step > 0 && (
          <Button variant="ghost" onClick={() => go(step - 1)}>
            Back
          </Button>
        )}
        <div className="ml-auto flex gap-2" key={step}>
          {step === 2 ? (
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          ) : (
            <Button
              variant={(step === 0 ? hasModel : hasSandbox) ? "primary" : "ghost"}
              onClick={() => go(step + 1)}
            >
              {(step === 0 ? hasModel : hasSandbox) ? "Continue" : "Skip for Now"}
            </Button>
          )}
        </div>
      </footer>
    </Dialog>
  );
}

/** Setup's subscriptions: Connect with Dari, and what is already connected through it. */
function DariStep({
  org,
  config,
  linked,
  onConnected,
}: {
  org: string;
  config: DariLinkBrowserConfig;
  linked: CredentialInfo[];
  onConnected(): Promise<void>;
}) {
  const dari = useDariConnect(org, config, onConnected);
  return (
    <section className="space-y-4" aria-label="Subscriptions">
      <h3 className="text-sm font-medium text-muted-foreground">
        Or Connect a Claude or ChatGPT Plan
      </h3>
      {linked.length > 0 && (
        <ul className="panel divide-y divide-border">
          {linked.map((credential) => (
            <li key={credential.id} className="flex items-center gap-2 px-4 py-3.5 text-sm">
              <Check className="size-4 shrink-0 text-success" aria-hidden="true" />
              <span className="min-w-0 truncate">{credential.name}</span>
              <span className="ml-auto truncate text-muted-foreground">
                {credentialAccess(credential)}
              </span>
            </li>
          ))}
        </ul>
      )}
      <Button
        variant="secondary"
        className="w-full"
        disabled={dari.connecting}
        onClick={dari.connect}
      >
        {dari.connecting ? "Connecting…" : linked.length ? "Update Plans" : "Connect with Dari"}
      </Button>
      {dari.error && (
        <p role="alert" className="text-sm leading-6 text-destructive">
          {dari.error}
        </p>
      )}
    </section>
  );
}
