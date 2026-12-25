import { ChevronLeft, ChevronRight } from "lucide-react";
import React from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { fetchTask, type TaskItem } from "../api";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { useRepoParams } from "../paths";
import { GitHubMark } from "../primitives/GitHubMark";
import { pageGutter } from "../primitives/layout";
import { Breadcrumbs, Button, Notice, PageFrame } from "../primitives/ui";
import { useDocumentTitle, useGitHubUrl } from "../session";
import { useOrg } from "../shell/SiteLayout";
import { FeaturePullRequests } from "../task/FeaturePullRequests";
import { FeedbackSheet } from "../task/FeedbackSheet";
import { LiveTaskState } from "../task/LiveTaskState";
import {
  isTyping,
  queuePosition,
  type ReviewQueue,
  readQueue,
  type TaskRef,
  taskPagePath,
} from "../task/review-queue";
import { prefetchTaskFiles, rowFor, siteTaskSource } from "../task/site-source";
import { TaskActions } from "../task/TaskActions";
import { TaskCost, TaskGenerationControls } from "../task/TaskGenerationControls";
import { TaskSkeleton } from "../task/TaskSkeleton";
import { TaskView } from "../task/TaskView";
import { taskTitle } from "../task/task-title";
import { taskTechnicalDetails } from "../task/technical-details";

/** Whether a link goes to the configured GitHub / GHES host, so it can carry GitHub's mark. */
function isGitHub(url: string, githubUrl: string): boolean {
  try {
    return new URL(url).hostname.toLowerCase() === new URL(githubUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
}

/** Keyed by the route, so a new task never inherits the previous task's state or controls. */
export function TaskPage() {
  const { org } = useOrg();
  const { owner = "", name = "", runId = "", taskId = "" } = useRepoParams();
  return <TaskPageContent key={JSON.stringify([org.login, owner, name, runId, taskId])} />;
}

function TaskPageContent() {
  const { org } = useOrg();
  const githubUrl = useGitHubUrl();
  const { owner = "", name = "", runId = "", taskId = "" } = useRepoParams();
  const { label, pages, parent, repo: fullName = `${owner}/${name}` } = useEvaluationScope();
  const [task, setTask] = React.useState<TaskItem | null | undefined>(undefined);
  const [revisions, setRevisions] = React.useState<TaskItem[]>([]);
  // Sending feedback starts a revision, which the page then follows until it finishes.
  const [followed, setFollowed] = React.useState(0);
  const [edits, setEdits] = React.useState(0); // Of its limits, which the task.toml shown says.
  const title = taskTitle(task ?? { taskId });
  useDocumentTitle(`${title} · SelfBench`);
  const [error, setError] = React.useState<string | null>(null);

  const refresh = React.useCallback(async () => {
    try {
      const found = await fetchTask(org.login, fullName, runId, taskId);
      setTask(found.task);
      setRevisions(found.revisions);
      setError(null);
      return found;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return undefined;
    }
  }, [org.login, fullName, runId, taskId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a sent revision restarts the polling.
  React.useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const found = await refresh();
      const active =
        !found ||
        found.task.state === "in_progress" ||
        found.revisions.some((revision) => revision.state === "in_progress");
      if (!disposed && active) timer = setTimeout(() => void poll(), 3000);
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [refresh, followed]);

  const source = React.useMemo(
    () => (task ? siteTaskSource(org.login, fullName, task) : null),
    [org.login, fullName, task],
  );
  const technicalDetails = task ? taskTechnicalDetails(task.reason, task.reasonSummary) : undefined;

  const queue = readQueue(useLocation().state);
  const position = queue ? queuePosition(queue, { runId, taskId }) : undefined;
  const navigate = useNavigate();
  // Replacing keeps the browser's Back button one step from the list, however many tasks were seen.
  const goTo = React.useCallback(
    (target: TaskRef) => {
      if (queue) void navigate(taskPagePath(pages, target), { state: { queue }, replace: true });
    },
    [navigate, pages, queue],
  );
  const onDecided = () => {
    if (position?.next) goTo(position.next);
    else if (queue) void navigate(queue.back, { replace: true });
  };

  const next = position?.next;
  const loaded = task !== undefined;
  React.useEffect(() => {
    if (loaded && next) void prefetchTaskFiles(org.login, fullName, next).catch(() => undefined);
  }, [loaded, next, org.login, fullName]);

  if (error && task === undefined) {
    return (
      <PageFrame>
        <Notice>{error}</Notice>
      </PageFrame>
    );
  }
  if (task === undefined)
    return <TaskSkeleton fullName={label} pages={pages} parent={parent} taskId={taskId} />;
  if (task === null || !source) {
    return (
      <PageFrame>
        <Notice>
          Task not found. <Link to={pages}>Back to {label}</Link>
        </Notice>
      </PageFrame>
    );
  }
  return (
    <div className="grid h-full min-h-0 min-w-0 flex-none grid-cols-1 grid-rows-[auto_minmax(0,1fr)] overflow-hidden">
      <header
        className={`flex flex-wrap items-start justify-between gap-4 border-b border-border bg-background py-5 ${pageGutter}`}
      >
        <div className="min-w-0">
          <Breadcrumbs
            items={[
              parent,
              {
                label,
                to: queue?.backLabel === "Dataset" ? queue.back : pages,
                mono: true,
              },
              pages.startsWith("/docs-checks/")
                ? { label: "Task" }
                : { label: "Batch", to: `${pages}/batches/${encodeURIComponent(task.runId)}` },
            ]}
          />
          <h1
            className={`${task.title ? "" : "font-mono "}text-xl leading-7 font-medium wrap-anywhere`}
          >
            {task.sourceUrl ? (
              <a
                className="group hover:underline hover:underline-offset-4"
                href={task.sourceUrl}
                target="_blank"
                rel="noreferrer"
              >
                {title}
                {isGitHub(task.sourceUrl, githubUrl) && (
                  <GitHubMark className="ml-2 inline size-4 align-[-0.125em] text-faint group-hover:text-foreground" />
                )}
              </a>
            ) : (
              title
            )}
          </h1>
          {task.sourcePrs?.length ? (
            <FeaturePullRequests fullName={fullName} pullRequests={task.sourcePrs} />
          ) : null}
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
            <LiveTaskState task={task} org={org.login} fullName={fullName} />
            <TaskCost task={task} />
          </div>
          {error && (
            <Notice tone="info" className="mt-3">
              Task status could not be refreshed. Showing the last update. {error}
            </Notice>
          )}
          {task.pipelineStatus === "infrastructure_failed" &&
          (task.reason || task.reasonSummary) ? (
            <div className="mt-3 text-sm leading-6 text-muted-foreground">
              {task.reasonSummary && <p>{task.reasonSummary}</p>}
              {technicalDetails && (
                <details className="mt-2 [&_summary]:cursor-pointer [&_pre]:mt-2 [&_pre]:max-h-64 [&_pre]:overflow-auto [&_pre]:rounded-lg [&_pre]:border [&_pre]:border-border [&_pre]:bg-foreground/[0.03] [&_pre]:px-3.5 [&_pre]:py-3 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:leading-5 [&_pre]:text-foreground [&_pre]:whitespace-pre-wrap [&_pre]:wrap-anywhere">
                  <summary>Technical Details</summary>
                  <pre>{technicalDetails}</pre>
                </details>
              )}
            </div>
          ) : task.reasonSummary && task.state !== "accepted" ? (
            <p
              className="mt-2 max-w-[90ch] text-sm leading-6 text-muted-foreground wrap-anywhere"
              title={task.reasonSummary}
            >
              {task.reasonSummary}
            </p>
          ) : null}
        </div>
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
          {queue && position && <QueueNav queue={queue} position={position} onGo={goTo} />}
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
            <TaskGenerationControls
              task={task}
              org={org.login}
              fullName={fullName}
              onRequested={() => void refresh()}
            />
            <TaskActions
              org={org.login}
              fullName={fullName}
              task={task}
              onReview={setTask}
              onDecided={onDecided}
              onLimits={() => setEdits((count) => count + 1)}
            />
          </div>
        </div>
      </header>
      <TaskView
        key={edits}
        source={source}
        row={rowFor(task)}
        feedback={
          <FeedbackSheet
            org={org.login}
            fullName={fullName}
            task={task}
            revisions={revisions}
            onSent={() => setFollowed((count) => count + 1)}
          />
        }
      />
    </div>
  );
}

/** Previous / next through the list the task was opened from, also on `K` / `J`. */
function QueueNav({
  queue,
  position,
  onGo,
}: {
  queue: ReviewQueue;
  position: NonNullable<ReturnType<typeof queuePosition>>;
  onGo: (task: TaskRef) => void;
}) {
  const { previous, next } = position;
  React.useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (isTyping(event)) return;
      const target = event.key === "j" ? next : event.key === "k" ? previous : undefined;
      if (!target) return;
      event.preventDefault();
      onGo(target);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [previous, next, onGo]);
  return (
    <nav className="flex items-center gap-1" aria-label="Task Queue">
      <Link className="mr-2 text-xs text-muted-foreground hover:text-foreground" to={queue.back}>
        Back to {queue.backLabel}
      </Link>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label="Previous Task"
        title="Previous Task (K)"
        disabled={!previous}
        onClick={() => previous && onGo(previous)}
      >
        <ChevronLeft aria-hidden="true" />
      </Button>
      <span className="text-xs tabular-nums text-muted-foreground" role="status">
        {position.index + 1} of {queue.tasks.length}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label="Next Task"
        title="Next Task (J)"
        disabled={!next}
        onClick={() => next && onGo(next)}
      >
        <ChevronRight aria-hidden="true" />
      </Button>
    </nav>
  );
}
