import React from "react";
import { AGENT_MINUTES } from "../../../../src/contracts/agent-limit";
import { requestJson } from "../api";
import { useRepoParams } from "../paths";
import { InfoTooltip } from "../primitives/tooltip";
import { Button, Input, Notice, PageContent, PageHeader } from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { useOrg } from "../shell/SiteLayout";
import { GradingSites } from "./GradingSites";

type Result = { tone: "success" | "error"; text: string; retry?: boolean };

export function RepoSettingsPage() {
  const { org } = useOrg();
  const { owner = "", name = "" } = useRepoParams();
  useDocumentTitle(`Settings · ${owner}/${name} · SelfBench`);
  const path = `/api/orgs/${encodeURIComponent(org.login)}/repos/${owner}/${name}`;
  return (
    <PageContent key={path}>
      <PageHeader title="Settings" description="Choose how evaluations of this repository run." />
      <div className="grid gap-5">
        <AgentLimit path={path} />
        <GradingSites path={path} />
      </div>
    </PageContent>
  );
}

/** The repository's agent time limit, read on open and saved with the card's Save. */
function AgentLimit({ path }: { path: string }) {
  const [saved, setSaved] = React.useState<number>();
  const [minutes, setMinutes] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<Result>();
  const [attempt, setAttempt] = React.useState(0);
  // Saves started on this page. A read that began before one is out of date when it lands.
  const writes = React.useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` reads the limit again
  React.useEffect(() => {
    let live = true;
    const before = writes.current;
    const current = () => live && writes.current === before;
    requestJson<{ repo: { agentMinutes: number } }>(path).then(
      ({ repo }) => {
        if (!current()) return;
        setSaved(repo.agentMinutes);
        setMinutes(String(repo.agentMinutes));
        setResult(undefined);
      },
      (cause: Error) => current() && setResult({ tone: "error", text: cause.message, retry: true }),
    );
    return () => {
      live = false;
    };
  }, [path, attempt]);
  const value = Number(minutes);
  const valid =
    minutes !== "" &&
    Number.isInteger(value) &&
    value >= AGENT_MINUTES.min &&
    value <= AGENT_MINUTES.max;
  // Before the current limit has loaded, any valid value can still be saved.
  const changed = value !== saved;
  return (
    <div>
      {result && (
        <Notice tone={result.tone} className="mb-5">
          {result.text}
          {result.retry && (
            <Button size="small" onClick={() => setAttempt((count) => count + 1)}>
              Try Again
            </Button>
          )}
        </Notice>
      )}
      <form
        className="panel"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!valid || !changed || busy) return;
          setBusy(true);
          setResult(undefined);
          writes.current += 1;
          try {
            await requestJson(path, {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ agentMinutes: value }),
            });
            setSaved(value);
            setResult({ tone: "success", text: "Saved. New runs use this limit." });
          } catch (cause) {
            setResult({
              tone: "error",
              text: cause instanceof Error ? cause.message : "Could not save the limit",
            });
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="grid gap-5 p-6 sm:grid-cols-[minmax(0,1fr)_13rem] sm:items-start sm:gap-8">
          <div>
            <div className="flex items-center gap-1.5">
              <h2 className="text-base leading-7 font-medium">Agent Time Limit</h2>
              <InfoTooltip
                label={`How long a model may work on each task before it is stopped and graded, from ${AGENT_MINUTES.min} to ${AGENT_MINUTES.max} minutes. Leave room for the repository's test suite. Past runs keep the limit they ran with.`}
              />
            </div>
          </div>
          <div className="grid gap-2">
            <label htmlFor="agent-minutes" className="flex">
              <span className="sr-only">Agent Time Limit (Minutes)</span>
              <Input
                id="agent-minutes"
                type="number"
                min={AGENT_MINUTES.min}
                max={AGENT_MINUTES.max}
                required
                value={minutes}
                onChange={(event) => {
                  setMinutes(event.target.value);
                  // A notice about the last save no longer describes what the field holds.
                  if (result?.tone === "success") setResult(undefined);
                }}
                className="min-w-0 flex-1 rounded-r-none text-right tabular-nums"
              />
              <span className="flex shrink-0 items-center rounded-r-md border border-l-0 border-input bg-muted px-3 text-sm text-faint">
                Minutes
              </span>
            </label>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-3 border-t border-border bg-muted/40 px-6 py-3">
          <Button type="submit" variant="primary" disabled={!valid || !changed || busy}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </div>
      </form>
    </div>
  );
}
