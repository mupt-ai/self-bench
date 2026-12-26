import { GitBranch, History, LockKeyhole } from "lucide-react";
import React from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { isEvalName } from "../../../../src/contracts/evals";
import { type ConnectedRepo, fetchConnectedRepos, fetchTasks, type TaskItem } from "../api";
import { ActiveBatches } from "../batches/ActiveBatches";
import { useBatches } from "../batches/BatchProvider";
import { GenerateBatch } from "../batches/GenerateBatch";
import { batchPath } from "../batches/presentation";
import { AddTasksLink } from "../generation/AddTasksLink";
import { repoPagePath, useRepoParams } from "../paths";
import {
  Button,
  buttonStyles,
  EmptyState,
  Notice,
  PageContent,
  PageHeader,
} from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { useOrg } from "../shell/SiteLayout";
import { ReviewTaskList } from "../task/ReviewTaskList";
import { FILTERS, type Filter, TaskFilters } from "../task/TaskFilters";
import { TaskListSkeleton } from "../task/TaskListSkeleton";
import { taskKey } from "../task/task-deletion";

export function RepoPage() {
  const { org } = useOrg();
  const { owner = "", name = "" } = useRepoParams();
  return <RepoTasksPage key={`${org.login}/${owner}/${name}`} />;
}

function RepoTasksPage() {
  const batches = useBatches();
  const { org } = useOrg();
  const { owner = "", name = "" } = useRepoParams();
  const fullName = `${owner}/${name}`;
  // An eval has no GitHub repository: its tasks are workspace scenarios.
  const evalScope = isEvalName(fullName);
  useDocumentTitle(`Dataset · ${fullName} · SelfBench`);
  const [repo, setRepo] = React.useState<ConnectedRepo | null | undefined>(undefined);
  const [tasks, setTasks] = React.useState<TaskItem[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  // Filters live in the URL, so returning from a task (or a reload) keeps the list as it was.
  const location = useLocation();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const requested = params.get("state") as Filter | null;
  const filter: Filter = requested && FILTERS.includes(requested) ? requested : "accepted";
  const query = params.get("q") ?? "";
  const updateParams = (key: "state" | "q", value: string) =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );
  const setFilter = (value: Filter) => updateParams("state", value);
  const setQuery = (value: string) => updateParams("q", value);
  const [deleting, setDeleting] = React.useState(false);
  const [actionsTarget, setActionsTarget] = React.useState<HTMLDivElement | null>(null);
  const requestVersion = React.useRef(0);

  const loadTasks = React.useCallback(() => {
    const version = ++requestVersion.current;
    setError(null);
    setTasks(null);
    fetchTasks(org.login, fullName).then(
      (found) => version === requestVersion.current && setTasks(found),
      (cause: Error) => version === requestVersion.current && setError(cause.message),
    );
  }, [org.login, fullName]);
  const refreshTasks = React.useCallback(() => {
    if (deleting) return;
    const version = ++requestVersion.current;
    fetchTasks(org.login, fullName).then(
      (found) => version === requestVersion.current && setTasks(found),
      (cause: Error) => version === requestVersion.current && setError(cause.message),
    );
  }, [org.login, fullName, deleting]);

  React.useEffect(() => {
    if (batches.revision > 0) refreshTasks();
  }, [batches.revision, refreshTasks]);

  React.useEffect(() => {
    let cancelled = false;
    fetchConnectedRepos(org.login).then(
      (repos) => {
        if (cancelled) return;
        const found = repos.find((r) => r.fullName.toLowerCase() === fullName.toLowerCase());
        setRepo(found ?? null);
      },
      (cause: Error) => !cancelled && setError(cause.message),
    );
    loadTasks();
    return () => {
      cancelled = true;
    };
  }, [org.login, fullName, loadTasks]);

  // While anything is being built, re-read the list so stage and round move on their own.
  const building = (tasks ?? []).some((task) => task.state === "in_progress");
  React.useEffect(() => {
    if (!building || deleting) return;
    const timer = window.setInterval(() => {
      const version = requestVersion.current;
      fetchTasks(org.login, fullName).then(
        (found) => version === requestVersion.current && setTasks(found),
        () => undefined,
      );
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [building, deleting, org.login, fullName]);
  const counts = React.useMemo(() => {
    const result: Record<Filter, number> = {
      all: 0,
      needs_review: 0,
      accepted: 0,
      rejected: 0,
      failed: 0,
      cancelled: 0,
      in_progress: 0,
    };
    for (const task of tasks ?? []) {
      result.all += 1;
      result[task.state] += 1;
    }
    return result;
  }, [tasks]);
  const needle = query.trim().toLowerCase();
  const visible = (tasks ?? []).filter(
    (task) =>
      (filter === "all" || task.state === filter) &&
      (!needle ||
        task.taskId.toLowerCase().includes(needle) ||
        String(task.sourcePr ?? "").includes(needle) ||
        (task.title ?? "").toLowerCase().includes(needle) ||
        (task.sourcePrs ?? []).some((pr) => String(pr).includes(needle)) ||
        task.runId.toLowerCase().includes(needle)),
  );

  if (repo === null) {
    return (
      <PageContent>
        <p className="mb-4 text-base text-destructive">
          {evalScope ? (
            <>
              {fullName} is not an eval in {org.login}.{" "}
              <Link to="/custom">Back to Custom Benchmarks</Link>
            </>
          ) : (
            <>
              {fullName} is not connected in {org.login}. <Link to="/">Back to Repositories</Link>
            </>
          )}
        </p>
      </PageContent>
    );
  }

  return (
    <PageContent>
      <PageHeader
        title="Dataset"
        className="max-sm:flex-col max-sm:items-start"
        description={
          repo &&
          !evalScope && (
            <span className="inline-flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
              <span className="inline-flex items-center gap-1.5">
                <GitBranch className="size-3.5" aria-hidden="true" />
                <span className="font-mono">{repo.defaultBranch}</span>
              </span>
              {repo.private && (
                <span className="inline-flex items-center gap-1.5">
                  <LockKeyhole className="size-3.5" aria-hidden="true" />
                  Private
                </span>
              )}
            </span>
          )
        }
      >
        <AddTasksLink
          pages={repoPagePath(fullName)}
          custom={evalScope}
          variant={evalScope ? "primary" : "secondary"}
          disabled={deleting}
        />
        {!evalScope && (
          <>
            <Link
              className={buttonStyles.ghost}
              to={{ pathname: batchPath(fullName), search: location.search }}
            >
              <History aria-hidden="true" />
              Batch History
            </Link>
            <GenerateBatch
              repoId={batches.repoId}
              disabled={!repo || deleting}
              onStarted={(runId, warning) => {
                batches.refresh();
                if (warning !== undefined) {
                  void navigate(
                    { pathname: batchPath(fullName, runId), search: location.search },
                    { state: { batchStartWarning: warning } },
                  );
                }
              }}
            />
          </>
        )}
      </PageHeader>
      {repo && !evalScope && <ActiveBatches />}
      {error && tasks !== null && <Notice className="mb-4">{error}</Notice>}
      <section className="panel overflow-clip" aria-label="Dataset">
        <TaskFilters
          counts={tasks === null ? null : counts}
          filter={filter}
          onFilter={setFilter}
          query={query}
          onQuery={setQuery}
          disabled={deleting || tasks === null}
          actions={
            <div
              ref={setActionsTarget}
              className="flex items-center gap-2 border-t border-border px-4 py-3 empty:hidden"
            />
          }
        />
        {tasks === null && !error && <TaskListSkeleton />}
        {tasks === null && error && (
          <div role="alert">
            <EmptyState
              title="Could Not Load Tasks"
              className="border-0 bg-transparent shadow-none"
              action={<Button onClick={loadTasks}>Try Again</Button>}
            >
              {error}
            </EmptyState>
          </div>
        )}
        <ReviewTaskList
          actionsTarget={actionsTarget}
          org={org.login}
          fullName={fullName}
          visible={visible}
          back={`${location.pathname}${location.search}`}
          selectionScope={`${filter}/${query}`}
          onDeleting={(value) => {
            if (value) ++requestVersion.current;
            setDeleting(value);
          }}
          onDeleted={(deleted) =>
            setTasks((current) => current?.filter((task) => !deleted.has(taskKey(task))) ?? null)
          }
        />
        {tasks !== null && (
          <p
            className="border-t border-border px-4 py-3 text-xs tabular-nums text-muted-foreground"
            role="status"
          >
            {visible.length === tasks.length
              ? `${tasks.length} Tasks`
              : `${visible.length} of ${tasks.length} Tasks`}
          </p>
        )}
      </section>
    </PageContent>
  );
}
