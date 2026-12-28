import { type ReactNode, useId } from "react";
import type { TaskState } from "../../shared/api/client";
import { SearchInput, Select } from "../../shared/ui/ui";
import { STATE_LABEL } from "./state";

export type Filter = "all" | TaskState;
export const FILTERS: Filter[] = [
  "all",
  "in_progress",
  "needs_review",
  "accepted",
  "rejected",
  "failed",
  "cancelled",
];

export function TaskFilters({
  filters = FILTERS,
  counts,
  filter,
  onFilter,
  query,
  onQuery,
  disabled,
  actions,
}: {
  filters?: readonly Filter[];
  counts: Partial<Record<Filter, number>> | null;
  filter: Filter;
  onFilter(filter: Filter): void;
  query: string;
  onQuery(query: string): void;
  disabled: boolean;
  actions?: ReactNode;
}) {
  const statusId = useId();
  return (
    <div className="border-b border-border">
      <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <SearchInput
          className="w-full sm:max-w-80"
          placeholder="Search Tasks…"
          value={query}
          disabled={disabled}
          onChange={(event) => onQuery(event.target.value)}
          aria-label="Search Tasks"
        />
        <label
          htmlFor={statusId}
          className="flex shrink-0 items-center gap-3 text-sm font-medium text-muted-foreground [&>span]:flex-1 sm:[&>span]:w-48"
        >
          Status
          <Select
            id={statusId}
            value={filter}
            disabled={disabled}
            onChange={(event) => onFilter(event.target.value as Filter)}
          >
            {filters.map((key) => (
              <option key={key} value={key}>
                {key === "all" ? "All Tasks" : STATE_LABEL[key]}
                {counts ? ` (${counts[key]})` : ""}
              </option>
            ))}
          </Select>
        </label>
      </div>
      {actions}
    </div>
  );
}
