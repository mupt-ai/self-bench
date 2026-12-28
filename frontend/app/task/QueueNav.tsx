import { ArrowLeft, ChevronLeft, ChevronRight } from "lucide-react";
import React from "react";
import { Link } from "react-router";
import { Button } from "../../shared/ui/ui";
import { isTyping, type queuePosition, type ReviewQueue, type TaskRef } from "./review-queue";
/** Previous / next through the list the task was opened from, also on `K` / `J`. */
export function QueueNav({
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
    if (!previous && !next) return;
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
    <nav className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1" aria-label="Task Queue">
      <Link
        className="inline-flex min-h-8 items-center gap-1.5 rounded-md text-[13px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        to={queue.back}
      >
        <ArrowLeft className="size-3.5 shrink-0" aria-hidden="true" />
        Back to {queue.backLabel}
      </Link>
      {queue.tasks.length > 1 && (
        <div className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border">
          <Button
            variant="ghost"
            size="icon"
            className="size-8 text-muted-foreground"
            aria-label="Previous Task"
            aria-keyshortcuts="K"
            title="Previous Task (K)"
            disabled={!previous}
            onClick={() => previous && onGo(previous)}
          >
            <ChevronLeft className="size-4" aria-hidden="true" />
          </Button>
          <span className="px-1 text-xs tabular-nums text-muted-foreground" role="status">
            {position.index + 1} of {queue.tasks.length}
          </span>
          <Button
            variant="ghost"
            size="icon"
            className="size-8 text-muted-foreground"
            aria-label="Next Task"
            aria-keyshortcuts="J"
            title="Next Task (J)"
            disabled={!next}
            onClick={() => next && onGo(next)}
          >
            <ChevronRight className="size-4" aria-hidden="true" />
          </Button>
        </div>
      )}
    </nav>
  );
}
