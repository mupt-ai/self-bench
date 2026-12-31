import { Check, CircleX, Undo2, X } from "lucide-react";
import React from "react";
import { clearReview, formatAgo, putReview, type TaskItem } from "../../shared/api/client";
import { Button, Input } from "../../shared/ui/ui";
import { isTyping } from "./review-queue";

/** `A` approves and `R` rejects the task on screen. */
export function useDecisionKeys(enabled: boolean, approve: () => void, reject: () => void) {
  const actions = React.useRef({ approve, reject });
  actions.current = { approve, reject };
  React.useEffect(() => {
    if (!enabled) return;
    const onKey = (event: KeyboardEvent) => {
      if (isTyping(event) || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key !== "a" && event.key !== "r") return;
      event.preventDefault();
      actions.current[event.key === "a" ? "approve" : "reject"]();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);
}

/** Secondary in the toolbar, with a danger cue on the icon. */
export function RejectButton({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  return (
    <Button
      size="small"
      disabled={disabled}
      title="Reject (R)"
      aria-keyshortcuts="R"
      onClick={onClick}
    >
      <X className="size-3.5 text-destructive" aria-hidden="true" />
      Reject
    </Button>
  );
}

export function ReviewDecisionStamp({ approved }: { approved: boolean }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-sm bg-current/8 px-2 py-0.5 text-xs leading-4 font-medium ${approved ? "text-success" : "text-destructive"}`}
    >
      {approved ? (
        <Check aria-hidden="true" className="size-3.5" />
      ) : (
        <CircleX aria-hidden="true" className="size-3.5" />
      )}
      {approved ? "Approved" : "Rejected"}
    </span>
  );
}

/** The saved decision replaces the task's status stamp under its title. */
export function ReviewDecision({
  org,
  fullName,
  task,
  onReview,
}: {
  org: string;
  fullName: string;
  task: TaskItem;
  onReview: (updated: TaskItem) => void;
}) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  if (!task.review) return null;
  const undo = async () => {
    setBusy(true);
    setError(null);
    try {
      onReview(await clearReview(org, fullName, task.runId, task.taskId));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not clear the decision.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <ReviewDecisionStamp approved={task.review.decision === "approve"} />
      <span className="text-xs text-muted-foreground wrap-anywhere">
        {task.review.decidedBy} · {formatAgo(task.review.decidedAt)}
      </span>
      <button
        type="button"
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-sm px-1 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
        disabled={busy}
        onClick={() => void undo()}
      >
        <Undo2 aria-hidden="true" className="size-3.5" />
        <span className="underline decoration-current/40 underline-offset-2">Undo</span>
      </button>
      {error && (
        <span role="alert" className="basis-full text-xs text-destructive">
          {error}
        </span>
      )}
    </>
  );
}

/**
 * Approve decides in one click (or `A`); Reject (or `R`) asks for an optional reason first.
 * `onDecided` hears only new decisions, so the page can move on to the next task.
 */
export function ReviewBar({
  org,
  fullName,
  task,
  onReview,
  onDecided,
}: {
  org: string;
  fullName: string;
  task: TaskItem;
  onReview: (updated: TaskItem) => void;
  onDecided?: (updated: TaskItem) => void;
}) {
  const [rejecting, setRejecting] = React.useState(false);
  const [note, setNote] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Two quick presses of `A` land before `busy` re-renders; the ref drops the second.
  const saving = React.useRef(false);
  // A save that finishes after the reviewer moved to another task must not move them again.
  const mounted = React.useRef(true);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const decide = (decision: "approve" | "reject") => {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setError(null);
    putReview(org, fullName, task.runId, task.taskId, {
      decision,
      note: decision === "reject" ? note.trim() : "",
    }).then(
      (updated) => {
        saving.current = false;
        if (!mounted.current) return;
        setBusy(false);
        setRejecting(false);
        setNote("");
        onReview(updated);
        onDecided?.(updated);
      },
      (cause: Error) => {
        saving.current = false;
        setBusy(false);
        setError(cause.message);
      },
    );
  };
  useDecisionKeys(
    !rejecting,
    () => decide("approve"),
    () => setRejecting(true),
  );

  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
      {rejecting ? (
        <form
          className="flex flex-wrap items-center gap-2.5"
          onSubmit={(event) => {
            event.preventDefault();
            decide("reject");
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") setRejecting(false);
          }}
        >
          <Input
            className="w-64 max-w-full"
            placeholder="Why reject? (optional)"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            aria-label="Review Note"
            autoFocus
          />
          <Button type="submit" variant="destructive" disabled={busy}>
            {busy ? "Saving…" : "Confirm Reject"}
          </Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => setRejecting(false)}>
            Cancel
          </Button>
        </form>
      ) : (
        <>
          <RejectButton disabled={busy} onClick={() => setRejecting(true)} />
          <Button
            variant="primary"
            size="small"
            disabled={busy}
            title="Approve (A)"
            aria-keyshortcuts="A"
            onClick={() => decide("approve")}
          >
            {busy ? "Saving…" : "Approve"}
          </Button>
        </>
      )}
      {error && <span className="text-sm text-destructive">{error}</span>}
    </div>
  );
}
