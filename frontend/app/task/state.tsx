import type { TaskState } from "../../shared/api/client";

export const STATE_LABEL: Record<TaskState, string> = {
  needs_review: "Needs Review",
  accepted: "Accepted",
  rejected: "Rejected",
  failed: "Failed",
  cancelled: "Cancelled",
  in_progress: "In Progress",
};

/** Text with a status dot in lists, or a compact badge in the task header. */
export function StateStamp({ state, compact = false }: { state: TaskState; compact?: boolean }) {
  const colors: Record<TaskState, string> = {
    needs_review: "text-warning",
    accepted: "text-success",
    rejected: "text-muted-foreground",
    failed: "text-destructive",
    cancelled: "text-muted-foreground",
    in_progress: "text-warning",
  };
  return (
    <span
      className={`inline-flex items-center whitespace-nowrap text-xs font-medium ${
        compact
          ? "rounded-sm bg-current/8 px-2 py-0.5 leading-4"
          : "leading-5 after:ml-2 after:size-1.5 after:shrink-0 after:rounded-full after:bg-current after:content-['']"
      } ${colors[state]}`}
    >
      {STATE_LABEL[state]}
    </span>
  );
}

export function DifficultyStamp({ difficulty }: { difficulty: string }) {
  const labels: Record<string, string> = { easy: "Easy", medium: "Medium", hard: "Hard" };
  return (
    <span className="whitespace-nowrap text-xs leading-5 text-muted-foreground">
      {labels[difficulty] ?? difficulty}
    </span>
  );
}
