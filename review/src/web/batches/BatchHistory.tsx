import { ArrowRight } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { batchDate, batchName } from "./presentation";

const columns =
  "grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 md:grid-cols-[minmax(0,1fr)_10rem_12rem_1rem]";
export function BatchHistory({ children }: { children: ReactNode }) {
  return (
    <section className="panel" aria-label="Batch History">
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
