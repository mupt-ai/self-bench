import React from "react";
import { useLocation, useNavigate } from "react-router";
import { pageGutter } from "../../shared/ui/layout";
import { Breadcrumbs } from "../../shared/ui/ui";
import { GitHubMark } from "../primitives/GitHubMark";
import { QueueNav } from "./QueueNav";
import { queuePosition, type ReviewQueue, readQueue, type TaskRef } from "./review-queue";

type Crumbs = React.ComponentProps<typeof Breadcrumbs>["items"];

/**
 * The list the task was opened from, and how to move through it: Previous and Next replace the
 * page, so the browser's Back button stays one step from the list however many tasks were seen.
 */
export function useTaskQueue(
  /** The queue's entry for the task on screen. */
  find: (queue: ReviewQueue) => TaskRef | undefined,
  path: (task: TaskRef) => string,
) {
  const queue = readQueue(useLocation().state);
  const current = queue && find(queue);
  const position = queue && current ? queuePosition(queue, current) : undefined;
  const navigate = useNavigate();
  const paths = React.useRef(path);
  paths.current = path;
  const goTo = React.useCallback(
    (target: TaskRef) => {
      if (queue) void navigate(paths.current(target), { state: { queue }, replace: true });
    },
    [navigate, queue],
  );
  /** After a decision: on to the next task, or back to the list after the last one. */
  const advance = () => {
    if (position?.next) goTo(position.next);
    else if (queue) void navigate(queue.back, { replace: true });
  };
  return { queue, position, goTo, advance };
}

/**
 * The frame every benchmark's task page shares: breadcrumbs, the title (linked to its source),
 * whatever the task says about itself, the queue it was opened from, its actions, and its files.
 */
export function TaskPageShell({
  breadcrumbs,
  title,
  mono,
  href,
  github,
  status,
  summary,
  queue,
  position,
  onGo,
  actions,
  children,
}: {
  breadcrumbs: Crumbs;
  title: string;
  mono?: boolean;
  /** The pull request or page the task was built from. */
  href?: string | undefined;
  /** Whether `href` is on GitHub, so it carries GitHub's mark. */
  github?: boolean;
  /** Task status and adjacent metadata, below the title on every task page. */
  status?: React.ReactNode;
  summary?: React.ReactNode;
  queue: ReviewQueue | undefined;
  position: ReturnType<typeof queuePosition>;
  onGo: (task: TaskRef) => void;
  actions?: React.ReactNode;
  /** The task's files. */
  children: React.ReactNode;
}) {
  return (
    <div className="grid h-full min-h-0 min-w-0 flex-none grid-cols-1 grid-rows-[auto_minmax(0,1fr)] overflow-hidden">
      <header
        className={`grid min-w-0 gap-3 border-b border-border bg-background py-4 ${pageGutter}`}
      >
        <div className="min-w-0">
          <Breadcrumbs items={breadcrumbs} />
          <h1 className={`${mono ? "font-mono " : ""}text-xl leading-7 font-medium wrap-anywhere`}>
            {href ? (
              <a
                className="group hover:underline hover:underline-offset-4"
                href={href}
                target="_blank"
                rel="noreferrer"
              >
                {title}
                {github && (
                  <GitHubMark className="ml-2 inline size-4 align-[-0.125em] text-faint group-hover:text-foreground" />
                )}
              </a>
            ) : (
              title
            )}
          </h1>
          {(status || actions) && (
            <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-2">
              {status && (
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">{status}</div>
              )}
              {actions && (
                <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
                  {actions}
                </div>
              )}
            </div>
          )}
          {summary}
        </div>
        {queue && position && <QueueNav queue={queue} position={position} onGo={onGo} />}
      </header>
      {children}
    </div>
  );
}
