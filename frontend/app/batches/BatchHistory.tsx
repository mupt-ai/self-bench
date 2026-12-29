import { ArrowRight, History } from "lucide-react";
import type { ReactNode } from "react";
import { Link, type To } from "react-router";
import { cn } from "../../shared/ui/cn";
import { buttonStyles } from "../../shared/ui/ui";
import { batchDate, batchName } from "./presentation";

export function HistoryLink({ to }: { to: To }) {
  return (
    <Link
      to={to}
      aria-label="History"
      title="History"
      className={cn(
        buttonStyles.ghost,
        "ml-auto w-9 px-0 text-muted-foreground hover:text-foreground",
      )}
    >
      <History aria-hidden="true" />
    </Link>
  );
}

const columns =
  "grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 md:grid-cols-[minmax(0,1fr)_10rem_12rem_1rem]";
export function BatchHistory({ children }: { children: ReactNode }) {
  return (
    <section className="panel" aria-label="History">
      <div
        className={`${columns} border-b border-border bg-muted px-4 py-2.5 text-xs font-medium text-faint max-md:hidden`}
        aria-hidden="true"
      >
        <span>Batch</span>
        <span>Status</span>
        <span>Progress</span>
        <span />
      </div>
      <ul className="divide-y divide-border">{children}</ul>
    </section>
  );
}
export function BatchRow({
  id,
  to,
  date,
  detail,
  status,
  progress,
}: {
  id: string;
  to: string;
  date: string;
  detail: string;
  status: ReactNode;
  progress: ReactNode;
}) {
  return (
    <li>
      <Link to={to} className={`${columns} items-center px-4 py-3 hover:bg-accent`}>
        <span className="min-w-0">
          <span className="block font-mono text-sm font-medium">{batchName(id)}</span>
          <span className="mt-1 block truncate text-xs text-muted-foreground">
            <time dateTime={date}>{batchDate(date)}</time> · {detail}
          </span>
        </span>
        <span className="max-md:col-start-1 max-md:row-start-2">{status}</span>
        <span className="text-xs leading-5 text-muted-foreground tabular-nums max-md:col-start-1 max-md:row-start-3">
          {progress}
        </span>
        <ArrowRight
          className="size-4 text-muted-foreground max-md:col-start-2 max-md:row-start-1"
          aria-hidden="true"
        />
      </Link>
    </li>
  );
}
