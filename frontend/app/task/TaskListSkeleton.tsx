import { cn } from "../../shared/ui/cn";
import { TaskListHeader } from "./TaskList";
import { taskDetailsLayout, taskRowLayout } from "./task-list-layout";

export function TaskListSkeleton({ heading = "Difficulty" }: { heading?: string }) {
  return (
    <>
      <TaskListHeader heading={heading} />
      <ul
        className="pointer-events-none list-none divide-y divide-border"
        aria-busy="true"
        aria-label="Loading Tasks"
      >
        {[0, 1, 2, 3, 4].map((index) => (
          <li key={index} className={cn(taskRowLayout, "py-3")}>
            <span className="size-4 bg-muted" />
            <div className={taskDetailsLayout}>
              <span className="grid min-w-0 gap-3 py-1">
                <span
                  className={cn(
                    "h-3.5 max-w-72 animate-pulse bg-muted motion-reduce:animate-none",
                    index % 2 ? "w-4/5" : "w-full",
                  )}
                />
                <span className="h-2.5 w-3/5 max-w-48 animate-pulse bg-muted motion-reduce:animate-none" />
              </span>
              <span className="hidden h-3 w-12 bg-muted xl:block" />
              <span className="flex gap-6 md:contents">
                <span className="h-3 w-12 bg-muted" />
                <span className="h-3 w-20 bg-muted" />
              </span>
            </div>
            <span />
          </li>
        ))}
      </ul>
    </>
  );
}
