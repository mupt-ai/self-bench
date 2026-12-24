import React from "react";
import { MAX_GRADING_HOSTS, parseGradingHosts } from "../../../../src/contracts/grading-hosts";
import { requestJson } from "../api";
import { cn } from "../primitives/cn";
import { InfoTooltip } from "../primitives/tooltip";
import { Button, controlStyles, Notice } from "../primitives/ui";

type Reply = { repo: { gradingHosts: string[] } };

/** The sites a repository's tests may reach while they are graded, one per line. */
export function GradingSites({ path }: { path: string }) {
  const [saved, setSaved] = React.useState<string[]>();
  const [text, setText] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [done, setDone] = React.useState(false);
  const [error, setError] = React.useState<string>();
  const [attempt, setAttempt] = React.useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` reads the sites again
  React.useEffect(() => {
    let live = true;
    requestJson<Reply>(path).then(
      ({ repo }) => {
        if (!live) return;
        setSaved(repo.gradingHosts);
        setText(repo.gradingHosts.join("\n"));
        setError(undefined);
      },
      (cause: Error) => live && setError(cause.message),
    );
    return () => {
      live = false;
    };
  }, [path, attempt]);
  const { hosts, invalid } = parseGradingHosts(text);
  const problem =
    invalid.length > 0
      ? `Not a site: ${invalid.join(", ")}. Name sites such as example.com.`
      : hosts.length > MAX_GRADING_HOSTS
        ? `List up to ${MAX_GRADING_HOSTS} sites.`
        : undefined;
  const changed = saved !== undefined && hosts.join() !== saved.join();
  return (
    <form
      className="panel"
      onSubmit={async (event) => {
        event.preventDefault();
        if (problem || !changed || busy) return;
        setBusy(true);
        setDone(false);
        setError(undefined);
        try {
          const { repo } = await requestJson<Reply>(path, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ gradingHosts: hosts }),
          });
          setSaved(repo.gradingHosts);
          setText(repo.gradingHosts.join("\n"));
          setDone(true);
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : "Could not save the sites");
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="grid gap-4 p-6">
        <div className="flex items-center gap-1.5">
          <h2 className="text-base leading-7 font-medium">Sites Tests Can Reach</h2>
          <InfoTooltip label="Tests are graded without internet access, so a test that loads an outside site fails whatever the model wrote. List the sites your tests load, one per line. The model's code runs during grading too, so leave out any site that holds the solution, such as github.com. New runs and re-grades use this list." />
        </div>
        <textarea
          aria-label="Sites Tests Can Reach"
          aria-invalid={problem !== undefined}
          rows={3}
          className={cn(controlStyles, "h-auto w-full resize-y py-2 font-mono")}
          disabled={saved === undefined || busy}
          placeholder="example.com"
          spellCheck={false}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setDone(false);
          }}
        />
        {problem && <Notice tone="error">{problem}</Notice>}
        {error && (
          <Notice tone="error">
            {error}
            {saved === undefined && (
              <Button size="small" onClick={() => setAttempt((count) => count + 1)}>
                Try Again
              </Button>
            )}
          </Notice>
        )}
        {done && <Notice tone="success">Saved. New runs and re-grades use these sites.</Notice>}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-3 border-t border-border bg-muted/40 px-6 py-3">
        <Button type="submit" variant="primary" disabled={!!problem || !changed || busy}>
          {busy ? "Saving…" : "Save"}
        </Button>
      </div>
    </form>
  );
}
