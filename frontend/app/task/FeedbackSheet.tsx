import React from "react";
import { Link } from "react-router";
import { MAX_FEEDBACK_LENGTH } from "../../../src/generation/tasks/feedback-limit";
import { formatAgo, sendTaskFeedback, type TaskItem } from "../../shared/api/client";
import { Block } from "../../shared/components/Script";
import { sheetBody, viewerLink } from "../../shared/components/viewer-ui";
import { cn } from "../../shared/ui/cn";
import { Button, controlStyles, fieldStyles, Notice } from "../../shared/ui/ui";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { GenerationPanel } from "../generation/GenerationPanel";
import { useGenerationSettings } from "../generation/useGenerationSettings";
import { useFeedbackRequest } from "./feedback-link";
import { taskPagePath } from "./review-queue";
import { SteeringForm } from "./SteeringForm";
import { StateStamp } from "./state";

/**
 * Feedback on a finished task starts an agent that revises it. The revision is a new task of the
 * same PR or scenario, so this task and the evaluations that ran it stay as they are.
 */
export function FeedbackSheet({
  org,
  fullName,
  task,
  revisions,
  onSent,
}: {
  org: string;
  fullName: string;
  task: TaskItem;
  revisions: TaskItem[];
  onSent: (revision: TaskItem) => void;
}) {
  const { pages } = useEvaluationScope();
  const finished = task.state !== "in_progress";
  const generation = useGenerationSettings(org, fullName, finished);
  const { settings, valid } = generation;
  const request = useFeedbackRequest();
  const [feedback, setFeedback] = React.useState(request.text);
  const box = React.useRef<HTMLTextAreaElement>(null);
  // Arriving to give feedback puts the cursor in the box, after anything handed in.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each visit asks again.
  React.useEffect(() => {
    if (request.asked) box.current?.focus();
  }, [request.asked, request.visit]);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [sent, setSent] = React.useState<TaskItem | null>(null);
  const text = feedback.trim();

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!text || busy || !valid) return;
    setBusy(true);
    setError(null);
    try {
      const revision = await sendTaskFeedback(org, fullName, task, text, settings);
      setFeedback("");
      setSent(revision);
      onSent(revision);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={sheetBody}>
      {task.revisedFrom && (
        <Block
          title="Revised From"
          detail={
            <Link className={viewerLink} to={taskPagePath(pages, task.revisedFrom)}>
              {task.revisedFrom.taskId}
            </Link>
          }
          pad
        >
          <p className="text-sm leading-6 whitespace-pre-wrap wrap-anywhere">{task.feedback}</p>
        </Block>
      )}
      <div>
        {finished ? (
          <form className="grid gap-4" onSubmit={(event) => void submit(event)}>
            <label htmlFor="task-feedback" className={fieldStyles}>
              Feedback
              <textarea
                ref={box}
                id="task-feedback"
                rows={6}
                maxLength={MAX_FEEDBACK_LENGTH}
                placeholder="For example: the hidden tests pin the exact error message, which the instruction never asks for."
                className={cn(controlStyles, "h-auto resize-y py-2")}
                value={feedback}
                disabled={busy}
                onChange={(event) => setFeedback(event.target.value)}
              />
            </label>
            <GenerationPanel generation={generation} disabled={busy} />
            {error && <Notice>{error}</Notice>}
            {sent && !error && (
              <Notice tone="success">
                <span>Revision started.</span>
                <Link className={viewerLink} to={taskPagePath(pages, sent)}>
                  Open Revision
                </Link>
              </Notice>
            )}
            <div>
              <Button type="submit" variant="primary" disabled={busy || !text || !valid}>
                {busy ? "Starting…" : "Revise Task"}
              </Button>
            </div>
          </form>
        ) : (
          <SteeringForm org={org} fullName={fullName} task={task} />
        )}
      </div>
      {revisions.length > 0 && (
        <Block title="Revisions" detail={String(revisions.length)}>
          <ul className="divide-y divide-border">
            {revisions.map((revision) => (
              <li key={`${revision.runId}/${revision.taskId}`} className="grid gap-1.5 px-4 py-3">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <Link className={cn(viewerLink, "font-mono")} to={taskPagePath(pages, revision)}>
                    {revision.runId}
                  </Link>
                  <StateStamp state={revision.state} />
                  <span className="text-xs text-muted-foreground">
                    {[revision.startedBy, formatAgo(revision.startedAt)]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </div>
                {revision.feedback && (
                  <p className="line-clamp-3 text-sm leading-6 whitespace-pre-wrap wrap-anywhere text-muted-foreground">
                    {revision.feedback}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </Block>
      )}
    </div>
  );
}
