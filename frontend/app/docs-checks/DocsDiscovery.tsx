import { useEffect, useState } from "react";
import {
  coverageText,
  type DocsIdea,
  type SuggestionJob,
} from "../../../src/contracts/docs-suggestions";
import { requestJson } from "../../shared/api/client";
import { Button, EmptyState, Notice, SectionHeader } from "../../shared/ui/ui";
import { useBatches } from "../batches/BatchProvider";
import { GhostDiscovery } from "../primitives/ghosts";
import { ListSkeleton } from "../primitives/LoadingSkeleton";
import { useDocsData } from "./DocsLayout";
import { Idea } from "./Idea";

const active = ({ status }: Pick<SuggestionJob, "status">) =>
  status === "queued" || status === "reading";

/**
 * A docs batch's discovery, on its batch page: the sandbox reading the docs, then the tasks it
 * proposed, which a person edits and picks to generate.
 */
export function DocsDiscovery({ url }: { url: string }) {
  const data = useDocsData();
  const batches = useBatches();
  const [job, setJob] = useState<SuggestionJob>();
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [ideas, setIdeas] = useState<DocsIdea[]>([]);
  const [pick, setPick] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const dirty = job && ideas !== job.suggestions;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload restarts polling after retry.
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    const refresh = async () => {
      try {
        const next = await requestJson<SuggestionJob>(url, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setJob(next);
        setIdeas(next.suggestions);
        setPick(next.pending);
        setError("");
        if (active(next)) timer = window.setTimeout(refresh, 2500);
        // The page's state and progress come from the batch list, which polls more slowly.
        else batches.refresh();
      } catch (cause) {
        if (!controller.signal.aborted) setError((cause as Error).message);
      }
    };
    void refresh();
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [url, reload]);
  async function update(action: "retry" | "generate" | "save") {
    if (!job || busy) return;
    setBusy(true);
    setError("");
    try {
      const next = await requestJson<SuggestionJob>(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action,
          version: job.version,
          ...(action !== "retry" && { suggestions: ideas }),
          ...(action === "generate" && { pick }),
        }),
      });
      setJob(next);
      setIdeas(next.suggestions);
      if (action === "retry") setReload((n) => n + 1);
      if (action === "generate") {
        data.reload();
        setPick([]);
      }
      batches.refresh();
    } catch (cause) {
      setError((cause as Error).message);
      if (action === "generate") data.reload();
    } finally {
      setBusy(false);
    }
  }
  const valid = ideas.every((idea) => idea.title.trim() && idea.description.trim());
  const remaining = ideas.length - (job?.submitted.length ?? 0);
  return (
    <section className="mt-6" aria-label="Discovery">
      {error && (
        <Notice className="mb-4">
          {error}
          <Button onClick={() => setReload((n) => n + 1)}>Reload</Button>
        </Notice>
      )}
      {!job && !error && <ListSkeleton label="Loading Discovery" />}
      {job && active(job) && (
        <EmptyState
          visual={<GhostDiscovery />}
          title={job.status === "queued" ? "Starting Discovery" : "Reading Docs"}
        >
          <span role="status">
            Discovery runs in a separate sandbox. The tasks it finds will appear here to choose
            from.
          </span>
        </EmptyState>
      )}
      {job?.status === "failed" && (
        <Notice>
          {job.error}
          <Button disabled={busy} onClick={() => update("retry")}>
            Retry Discovery
          </Button>
        </Notice>
      )}
      {job?.status === "ready" && (
        <>
          <SectionHeader
            title={job.submitted.length ? "Discovery" : "Choose Tasks to Generate"}
            description={
              <span className="wrap-anywhere">
                {coverageText(job)} · {job.model} · {job.sandbox}
              </span>
            }
          />
          {remaining > 0 ? (
            <fieldset
              disabled={busy}
              className="panel min-w-0 divide-y divide-border"
              aria-label="Discovered Tasks"
            >
              {ideas.map((idea, i) => {
                const n = i + 1;
                if (job.submitted.includes(n)) return null;
                const selected = pick.includes(n);
                const toggle = () => setPick(selected ? pick.filter((v) => v !== n) : [...pick, n]);
                if (job.pending.includes(n))
                  return (
                    <label key={n} className="flex items-center gap-3 p-4 text-sm wrap-anywhere">
                      <input type="checkbox" checked={selected} onChange={toggle} />
                      Retry: {idea.title}
                    </label>
                  );
                return (
                  <Idea
                    key={n}
                    idea={idea}
                    selected={selected}
                    toggle={toggle}
                    change={(value) => setIdeas(ideas.map((old, j) => (j === i ? value : old)))}
                  />
                );
              })}
              <div className="flex flex-wrap items-center justify-end gap-2 p-4">
                {dirty && (
                  <Button disabled={busy || !valid} onClick={() => update("save")}>
                    Save Edits
                  </Button>
                )}
                <Button
                  variant="primary"
                  disabled={busy || !valid || !pick.length}
                  onClick={() => update("generate")}
                >
                  {busy
                    ? "Submitting…"
                    : pick.length
                      ? `Generate ${pick.length} ${pick.length === 1 ? "Task" : "Tasks"}`
                      : "Generate Tasks"}
                </Button>
              </div>
            </fieldset>
          ) : (
            <p className="text-sm text-muted-foreground" role="status">
              Every discovered task has been sent to be generated.
            </p>
          )}
        </>
      )}
    </section>
  );
}
