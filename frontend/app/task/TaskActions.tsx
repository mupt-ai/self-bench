import { MessageSquareText } from "lucide-react";
import React from "react";
import { Link, useNavigate } from "react-router";
import type { TaskItem } from "../../shared/api/client";
import { cn } from "../../shared/ui/cn";
import { Button, buttonStyles } from "../../shared/ui/ui";
import { feedbackLink } from "./feedback-link";
import { LimitsDialog } from "./LimitsDialog";
import { ReviewBar } from "./ReviewBar";
import { isTyping } from "./review-queue";

/**
 * The task's actions: Give Feedback (or `F`), which opens the Feedback tab with the cursor in it,
 * and, once the task is built, Edit Limits, Approve and Reject. Feedback on a finished task revises it; on one
 * still generating, it steers the author.
 */
export function TaskActions({
  org,
  fullName,
  task,
  onReview,
  onDecided,
  onLimits,
}: {
  org: string;
  fullName: string;
  task: TaskItem;
  onReview: (updated: TaskItem) => void;
  onDecided?: (updated: TaskItem) => void;
  /** Told when the task's limits, and so its task.toml, changed. */
  onLimits?: () => void;
}) {
  const [editing, setEditing] = React.useState(false);
  const navigate = useNavigate();
  const reviewable =
    task.state !== "in_progress" && task.state !== "failed" && task.state !== "cancelled";
  React.useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (isTyping(event) || event.key !== "f" || event.metaKey || event.ctrlKey) return;
      event.preventDefault();
      void navigate(feedbackLink(""));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate]);
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
      <Link
        className={cn(buttonStyles.secondary, "h-8 px-3 text-[13px] [&>svg]:size-3.5")}
        to={feedbackLink("")}
        title={task.state === "in_progress" ? "Steer the author (F)" : "Revise this task (F)"}
      >
        <MessageSquareText className="size-4" aria-hidden="true" />
        Give Feedback
      </Link>
      {task.pipelineStatus === "accepted" && (
        <Button size="small" onClick={() => setEditing(true)}>
          Edit Limits
        </Button>
      )}
      {editing && (
        <LimitsDialog
          org={org}
          fullName={fullName}
          tasks={[task]}
          onClose={() => setEditing(false)}
          onSaved={onLimits}
        />
      )}
      {reviewable && !task.review && (
        <ReviewBar
          org={org}
          fullName={fullName}
          task={task}
          onReview={onReview}
          onDecided={onDecided}
        />
      )}
    </div>
  );
}
