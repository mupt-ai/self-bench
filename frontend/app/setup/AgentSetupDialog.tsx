import { Check, Copy } from "lucide-react";
import React from "react";
import { cn } from "../../shared/ui/cn";
import { Button, Notice } from "../../shared/ui/ui";
import { copyText } from "../lib/copy-text";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "../primitives/Dialog";
import { agentPrompt } from "./agent-prompt";

/** Setup by agent: a prompt for the person's coding agent, which does the rest from the CLI. */
export function AgentSetupDialog({
  org,
  onManual,
  onClose,
}: {
  org: string;
  onManual(): void;
  onClose(): void;
}) {
  const prompt = agentPrompt(window.location.origin, org);
  const shown = React.useRef<HTMLPreElement>(null);
  const [copied, setCopied] = React.useState<"idle" | "copied" | "failed">("idle");
  React.useEffect(() => {
    if (copied !== "copied") return;
    const timer = window.setTimeout(() => setCopied("idle"), 2_500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const copy = async () => setCopied((await copyText(prompt, shown.current)) ? "copied" : "failed");
  return (
    <Dialog
      initialFocus={shown}
      onDismiss={onClose}
      size="wide"
      className="max-w-[50rem]"
      aria-labelledby="setup-title"
      aria-describedby="setup-description"
    >
      <DialogHeader
        title="Set Up with Your Agent"
        titleId="setup-title"
        description="Paste this into your coding agent, in the repository you want to benchmark."
        descriptionId="setup-description"
        onClose={onClose}
      />
      <DialogBody>
        <pre
          ref={shown}
          tabIndex={-1}
          className="rounded-md border border-border bg-background p-4 font-mono text-xs leading-6 whitespace-pre-wrap outline-none! wrap-anywhere"
        >
          {/* A line that wraps keeps its indent. */}
          {prompt.split("\n").map((line, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the prompt's lines never move.
            <span key={index} className={cn("block min-h-6", line.startsWith("   ") && "pl-[3ch]")}>
              {line.trimStart()}
            </span>
          ))}
        </pre>
        {copied === "failed" && (
          <Notice>
            Copying is not available here. The prompt is selected; press ⌘C or Ctrl+C to copy it.
          </Notice>
        )}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onManual}>
          Set Up Manually
        </Button>
        <Button variant="primary" onClick={() => void copy()}>
          {copied === "copied" ? (
            <Check className="size-4" aria-hidden="true" />
          ) : (
            <Copy className="size-4" aria-hidden="true" />
          )}
          <span aria-live="polite">{copied === "copied" ? "Copied" : "Copy Prompt"}</span>
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
