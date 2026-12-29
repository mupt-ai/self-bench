import { ArrowLeft, ArrowRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useParams } from "react-router";
import { selectionLabel } from "../../../src/contracts/docs-checks";
import {
  coverageText,
  type DocsIdea,
  type SuggestionJob,
} from "../../../src/contracts/docs-suggestions";
import { requestJson } from "../../shared/api/client";
import {
  Button,
  buttonStyles,
  EmptyState,
  Notice,
  PageContent,
  PageHeader,
  SectionHeader,
} from "../../shared/ui/ui";
import { BatchMetrics } from "../batches/BatchProgress";
import { batchDate, batchName } from "../batches/presentation";
import { GhostDiscovery } from "../primitives/ghosts";
import { queueState, taskPagePath } from "../task/review-queue";
import { DifficultyStamp, StateStamp } from "../task/state";
import { active, DocsBatchState, useAddress } from "./DocsBatches";
import { useDocsData } from "./DocsLayout";
import { Idea } from "./Idea";
export function ReviewSuggestions() {
  const { jobId } = useParams();
  const { base, pages } = useAddress();
  return <Review key={`${base}/${jobId}`} url={`${base}/${jobId}`} pages={pages} />;
}
function Review({ url, pages }: { url: string; pages: string }) {
  const { search } = useLocation();
  const data = useDocsData();
  const top = useRef<HTMLAnchorElement>(null);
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
        setPick([]);
        top.current?.scrollIntoView({ block: "start" });
      }
    } catch (cause) {
      setError((cause as Error).message);
      if (action === "generate") data.reload();
    } finally {
      setBusy(false);
    }
  }
  const valid = ideas.every((idea) => idea.title.trim() && idea.description.trim());
  const tasks = data.tasks.filter((t) => job?.taskRuns?.includes(t.runId));
  const review = tasks.filter((t) => t.state === "needs_review");
  const running = tasks.filter((t) => t.state === "in_progress");
  const back = `${pages}/batches/${job?.id}${search}`;
  const remaining = ideas.length - (job?.submitted.length ?? 0);
  return (
    <PageContent>
      <Link
        ref={top}
        className="mb-5 scroll-mt-8 inline-flex items-center gap-2 text-sm font-medium text-muted-foreground hover:text-foreground"
        to={`${pages}/batches${search}`}
      >
        <ArrowLeft className="size-3.5" aria-hidden />
        Back to History
      </Link>
      {(error || data.error) && (
        <Notice>
          {error || data.error}
          <Button
            onClick={() => {
              setReload((n) => n + 1);
              data.reload();
            }}
          >
            Reload
          </Button>
        </Notice>
      )}
      {!job && !error && <p role="status">Loading batch…</p>}
      {job && (
        <>
          <PageHeader
            title={
              <span className="inline-flex flex-wrap items-center gap-3">
                <span className="font-mono font-medium">{batchName(job.id)}</span>
                <DocsBatchState job={job} tasks={tasks} data={data} />
              </span>
            }
            description={
              <span className="wrap-anywhere">
                {batchDate(new Date(job.createdAt).toISOString())} · {selectionLabel(job.paths)} ·{" "}
                {job.model} · {job.sandbox}
              </span>
            }
          >
            {review[0] && (
              <Link
                className={buttonStyles.primary}
                to={taskPagePath(pages, review[0])}
                state={queueState(review, back, "Batch")}
              >
                Review Tasks
                <ArrowRight aria-hidden />
              </Link>
            )}
          </PageHeader>
          {active(job) && (
            <EmptyState
              visual={<GhostDiscovery />}
              title={job.status === "queued" ? "Starting Discovery" : "Reading Docs"}
            >
              <span role="status">
                Discovery runs in a separate sandbox. Return to History to choose tasks.
              </span>
            </EmptyState>
          )}
          {job.status === "failed" && (
            <Notice>
              {job.error}
              <Button disabled={busy} onClick={() => update("retry")}>
                Retry Discovery
              </Button>
            </Notice>
          )}
          {job.status === "ready" && (
            <>
              {job.submitted.length > 0 && (
                <BatchMetrics
                  discovered={ideas.length}
                  metrics={[
                    ["In Progress", running.length, "text-warning"],
                    ["Needs Review", review.length, "text-warning"],
                    [
                      "Accepted",
                      tasks.filter((t) => t.state === "accepted").length,
                      "text-success",
                    ],
                    [
                      "Failed",
                      tasks.filter((t) => t.state === "failed").length,
                      "text-destructive",
                    ],
                  ]}
                />
              )}
              {job.submitted.length > 0 && (
                <section className="mt-6">
                  <SectionHeader title="Tasks">
                    <Link
                      to={pages}
                      className="inline-flex items-center gap-2 text-sm font-medium text-muted-foreground hover:text-foreground"
                    >
                      View Dataset <ArrowRight className="size-3.5" aria-hidden />
                    </Link>
                  </SectionHeader>
                  {tasks.length > 0 ? (
                    <ul className="panel divide-y divide-border" aria-label="Batch Tasks">
                      {tasks.map((task) => (
                        <li key={task.runId}>
                          <Link
                            className="grid items-center gap-3 px-4 py-3 text-sm hover:bg-accent sm:grid-cols-[minmax(0,1fr)_6rem_8rem]"
                            to={taskPagePath(pages, task)}
                            state={queueState(tasks, back, "Batch")}
                          >
                            <span className="wrap-anywhere">{task.title || task.taskId}</span>
                            <span className="flex items-center gap-4 sm:contents">
                              <DifficultyStamp difficulty={task.difficulty} />
                              <StateStamp state={task.state} />
                            </span>
                          </Link>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p role="status">
                      {data.error
                        ? "Tasks unavailable."
                        : data.loaded
                          ? "These tasks are no longer in the dataset."
                          : "Loading tasks…"}
                    </p>
                  )}
                </section>
              )}
              <section className="mt-6">
                <SectionHeader
                  title={job.submitted.length ? "Discovery" : "Choose Tasks to Generate"}
                  description={<span>{coverageText(job)}</span>}
                />
                {remaining > 0 && (
                  <fieldset
                    disabled={busy}
                    className="panel min-w-0 divide-y divide-border"
                    aria-label="Discovered Tasks"
                  >
                    {ideas.map((idea, i) => {
                      const n = i + 1;
                      if (job.submitted.includes(n)) return null;
                      const selected = pick.includes(n);
                      const toggle = () =>
                        setPick(selected ? pick.filter((v) => v !== n) : [...pick, n]);
                      if (job.pending.includes(n))
                        return (
                          <label
                            key={n}
                            className="flex items-center gap-3 p-4 text-sm wrap-anywhere"
                          >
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
                          change={(value) =>
                            setIdeas(ideas.map((old, j) => (j === i ? value : old)))
                          }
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
                )}
              </section>
            </>
          )}
        </>
      )}
    </PageContent>
  );
}
