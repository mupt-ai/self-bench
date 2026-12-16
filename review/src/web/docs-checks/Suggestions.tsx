import { ArrowRight, LoaderCircle, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { selectionLabel } from "../../../../src/contracts/docs-checks";
import {
  coverageText,
  type DocsIdea,
  type SuggestionJob,
} from "../../../../src/contracts/docs-suggestions";
import { repoPath, requestJson } from "../api";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { Button, buttonStyles, Notice, PageContent, PageHeader } from "../primitives/ui";
import { useOrg } from "../shell/SiteLayout";
import { useDocsData } from "./DocsLayout";
import { Idea } from "./Idea";

type Summary = Pick<SuggestionJob, "id" | "paths" | "fileCount" | "createdAt" | "status"> & {
  count: number;
};
const active = ({ status }: Pick<Summary, "status">) => status === "queued" || status === "reading";
const state = {
  queued: "Queued",
  reading: "Reading Docs",
  ready: "Review Suggestions",
  failed: "Failed",
};
function useAddress() {
  const { org } = useOrg();
  const { pages, label } = useEvaluationScope();
  return { pages, base: `${repoPath(org.login, label)}/docs-suggestions` };
}
export function SuggestionJobs() {
  const { base, pages } = useAddress();
  const [jobs, setJobs] = useState<Summary[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    const refresh = async () => {
      clearTimeout(timer);
      try {
        const reply = await requestJson<{ jobs: Summary[] }>(base, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setJobs(reply.jobs);
        setError("");
        if (reply.jobs.some(active)) timer = window.setTimeout(refresh, 4000);
      } catch (cause) {
        if (!controller.signal.aborted) setError((cause as Error).message);
      }
    };
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      clearTimeout(timer);
      controller.abort();
      window.removeEventListener("focus", refresh);
    };
  }, [base]);
  if (error) return <Notice>{error}</Notice>;
  if (!jobs.length) return null;
  const row = (job: Summary) => (
    <Link
      key={job.id}
      className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-4 py-3 text-sm hover:bg-accent focus-visible:outline-offset-[-2px]"
      to={`${pages}/suggestions/${job.id}`}
    >
      <span className="grid min-w-0 gap-1">
        <span className="font-mono wrap-anywhere">{job.paths}</span>
        <span className="text-xs text-muted-foreground">
          {job.fileCount > 0 && `${job.fileCount.toLocaleString()} files · `}
          {new Date(job.createdAt).toLocaleString()}
        </span>
      </span>
      <span className="flex items-center gap-2 font-medium">
        {active(job) && <LoaderCircle aria-hidden className="size-4 motion-safe:animate-spin" />}
        {job.status === "ready" && !job.count ? "Submitted" : state[job.status]}
        <ArrowRight aria-hidden className="size-4" />
      </span>
    </Link>
  );
  return (
    <section className="panel mb-5 overflow-hidden" aria-label="Task Suggestions">
      <h2 className="flex items-center gap-2 px-4 py-3 text-sm font-medium">
        <Sparkles aria-hidden className="size-4" />
        Task Suggestions
      </h2>
      {jobs.slice(0, 3).map(row)}
      {jobs.length > 3 && (
        <details>
          <summary className="cursor-pointer border-t border-border px-4 py-3 text-sm">
            Earlier Suggestions
          </summary>
          {jobs.slice(3).map(row)}
        </details>
      )}
    </section>
  );
}

export function ReviewSuggestions() {
  const { jobId } = useParams();
  const { base, pages } = useAddress();
  return <Review key={`${base}/${jobId}`} url={`${base}/${jobId}`} pages={pages} />;
}
function Review({ url, pages }: { url: string; pages: string }) {
  const navigate = useNavigate();
  const data = useDocsData();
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
        void navigate(pages);
      }
    } catch (cause) {
      setError((cause as Error).message);
      if (action === "generate") data.reload();
    } finally {
      setBusy(false);
    }
  }
  const valid = ideas.every((idea) => idea.title.trim() && idea.description.trim());
  const description =
    job && active(job)
      ? "You can leave this page. Open Task Suggestions in the dataset to come back."
      : job?.status === "ready"
        ? "Edit the ideas and select which tasks to generate."
        : undefined;
  return (
    <PageContent>
      <PageHeader title="Task Suggestions" description={description}>
        <Link className={buttonStyles.secondary} to={pages}>
          Back to Dataset
        </Link>
      </PageHeader>
      {error && (
        <Notice>
          {error} <Button onClick={() => setReload((n) => n + 1)}>Reload</Button>
        </Notice>
      )}
      {!job && !error && <p role="status">Loading suggestions…</p>}
      {job && (
        <section className="panel grid min-w-0 gap-4 p-4 sm:p-5">
          <div className="grid gap-1 border-b border-border pb-4 text-sm wrap-anywhere">
            <span className="font-mono">{selectionLabel(job.paths)}</span>
            <span className="text-muted-foreground">
              {coverageText(job)} · {job.model} · {job.sandbox} sandbox
            </span>
          </div>
          {active(job) && (
            <p role="status" className="flex items-center gap-3 py-4 text-sm">
              <LoaderCircle aria-hidden className="size-5 motion-safe:animate-spin" />
              {job.status === "queued"
                ? "Waiting for a sandbox…"
                : "Reading docs and suggesting tasks…"}
            </p>
          )}
          {job.status === "failed" && (
            <>
              <Notice>{job.error}</Notice>
              <div className="flex flex-wrap justify-end gap-2">
                <Link className={buttonStyles.secondary} to={`${pages}/add-task`}>
                  Change Docs
                </Link>
                <Button variant="primary" disabled={busy} onClick={() => update("retry")}>
                  Retry Suggestions
                </Button>
              </div>
            </>
          )}
          {job.status === "ready" && (
            <>
              <fieldset disabled={busy} className="grid min-w-0 gap-3" aria-label="Suggested Tasks">
                {ideas.map((idea, i) => {
                  const n = i + 1;
                  if (job.submitted.includes(n))
                    return (
                      <p key={n} className="text-sm text-muted-foreground wrap-anywhere">
                        Submitted: {idea.title}
                      </p>
                    );
                  const selected = pick.includes(n);
                  const toggle = () =>
                    setPick(selected ? pick.filter((v) => v !== n) : [...pick, n]);
                  if (job.pending.includes(n))
                    return (
                      <label key={n} className="flex items-center gap-3 text-sm wrap-anywhere">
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
              </fieldset>
              {job.submitted.length < ideas.length && (
                <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-4">
                  <Button disabled={busy || !dirty || !valid} onClick={() => update("save")}>
                    Save Edits
                  </Button>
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
              )}
            </>
          )}
        </section>
      )}
    </PageContent>
  );
}
