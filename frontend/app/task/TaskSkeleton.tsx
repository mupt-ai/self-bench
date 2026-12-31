import { sheetBody, tab, tabList } from "../../shared/components/viewer-ui";
import { pageGutter } from "../../shared/ui/layout";
import { Breadcrumbs } from "../../shared/ui/ui";
import { repoPagePath } from "../paths";
import { Skeleton } from "../primitives/LoadingSkeleton";
import { taskTitle } from "./task-title";

/** Reserve the same frame as the loaded task to avoid layout shifts. */
export function TaskSkeleton({
  fullName,
  taskId,
  pages = repoPagePath(fullName),
  parent = { label: "Code Generation", to: "/repos" },
  title = taskTitle({ taskId }),
  tabs = ["File", "Environment", "Pipeline"],
}: {
  fullName: string;
  taskId: string;
  pages?: string;
  parent?: { label: string; to?: string };
  title?: string;
  tabs?: readonly string[];
}) {
  return (
    <div
      className="grid h-full min-h-0 min-w-0 flex-none grid-cols-1 grid-rows-[auto_minmax(0,1fr)] overflow-hidden"
      role="status"
      aria-label="Loading Task"
    >
      <header className={`border-b border-border bg-background py-5 ${pageGutter}`}>
        <Breadcrumbs
          items={[parent, { label: fullName, to: pages, mono: true }, { label: "Task" }]}
        />
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="font-mono text-xl leading-7 font-medium wrap-anywhere">{title}</h1>
          <Skeleton className="h-5 w-20" />
        </div>
      </header>
      <div
        className="grid min-h-0 min-w-0 grid-cols-1 grid-rows-[140px_minmax(0,1fr)] md:grid-cols-[240px_minmax(0,1fr)] md:grid-rows-1"
        aria-hidden="true"
      >
        <aside className="overflow-hidden border-r border-b border-border md:border-b-0">
          <div className="flex h-11 items-center border-b border-border px-4 text-xs font-medium text-muted-foreground">
            Files
          </div>
          <div className="space-y-3 p-4">
            {["first", "second", "third", "fourth"].map((key) => (
              <Skeleton key={key} className="h-3 w-3/4" />
            ))}
          </div>
        </aside>
        <section className="grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)]">
          <div className={tabList}>
            {tabs.map((label) => (
              <span key={label} className={tab}>
                {label}
              </span>
            ))}
          </div>
          <div className={sheetBody}>
            <div className="panel space-y-4 p-4">
              <Skeleton className="h-3 w-1/3" />
              <Skeleton className="h-3 w-4/5" />
              <Skeleton className="h-3 w-3/5" />
              <Skeleton className="h-3 w-3/4" />
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
