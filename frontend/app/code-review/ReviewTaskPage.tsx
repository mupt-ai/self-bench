import { useEffect, useMemo, useRef } from "react";
import { Link, useLocation, useParams } from "react-router";
import { Button, Notice, PageFrame } from "../../shared/ui/ui";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { useDocumentTitle } from "../session";
import type { TaskSource } from "../sources/types";
import { RejectButton, ReviewDecisionStamp, useDecisionKeys } from "../task/ReviewBar";
import { StateStamp } from "../task/state";
import { TaskPageShell, useTaskQueue } from "../task/TaskPageShell";
import { TaskSkeleton } from "../task/TaskSkeleton";
import { TaskView } from "../task/TaskView";
import { CaseEvidence, caseLabel } from "./CaseRow";
import { useCodeReview } from "./CodeReviewLayout";
import { isCurrentReview } from "./protocol";
import { reviewTaskFiles } from "./task-files";

/** A Code Review task in the shared task page: its diff and rubric as files, its proof as Evidence. */
export function ReviewTaskPage() {
  const { taskId = "" } = useParams();
  const { search } = useLocation();
  const { pages, label, parent } = useEvaluationScope();
  const back = pages + search;
  const { base, data, act, busy, error } = useCodeReview();
  const entry = data?.cases.find((c) => c.id === taskId);
  const title = entry ? caseLabel(entry) : "Task";
  useDocumentTitle(`${title} · SelfBench`);
  const source = useMemo<TaskSource>(
    () => ({
      kind: "local",
      label,
      rows: [{ id: taskId, name: title }],
      loadFiles: (id) => reviewTaskFiles(base, id),
    }),
    [base, label, taskId, title],
  );
  const { queue, position, goTo, advance } = useTaskQueue(
    (list) => list.tasks.find((task) => task.taskId === taskId),
    (task) => `${pages}/tasks/${encodeURIComponent(task.taskId)}${search}`,
  );
  const next = position?.next?.taskId;
  useEffect(() => {
    if (next) void reviewTaskFiles(base, next).catch(() => undefined);
  }, [base, next]);
  // Two quick presses of a shortcut land before `busy` re-renders; the ref drops the second.
  const deciding = useRef(false);
  // A save that finishes after the reviewer moved on must not move them again.
  const shown = useRef<string | undefined>(taskId);
  shown.current = taskId;
  useEffect(
    () => () => {
      shown.current = undefined;
    },
    [],
  );
  const decide = (action: "approve" | "reject") => {
    if (!entry || !isCurrentReview(entry) || busy || deciding.current) return;
    if (entry.state === (action === "approve" ? "accepted" : "rejected")) return;
    deciding.current = true;
    const body = action === "approve" ? { revision: entry.revision } : {};
    void act(action, { caseId: entry.id, ...body })
      .then((saved) => {
        // A refused decision stays on the task, beside the reason.
        if (saved && shown.current === entry.id) advance();
      })
      .finally(() => {
        deciding.current = false;
      });
  };
  const approve = () => decide("approve");
  const reject = () => decide("reject");
  useDecisionKeys(!!entry && isCurrentReview(entry), approve, reject);
  if (!data && !error)
    return (
      <TaskSkeleton
        fullName={label}
        pages={back}
        parent={parent}
        taskId={taskId}
        title="Task"
        tabs={["File", "Evidence"]}
      />
    );
  if (!entry)
    return (
      <PageFrame>
        <Notice>
          {error || "Task not found."} <Link to={back}>Back to Dataset</Link>
        </Notice>
      </PageFrame>
    );
  const archived = !isCurrentReview(entry);
  return (
    <TaskPageShell
      breadcrumbs={[parent, { label, to: back, mono: true }, { label: "Task" }]}
      title={title}
      href={`https://github.com/${label}/pull/${entry.pullNumber}`}
      github
      status={
        <span role="status" className="inline-flex text-xs text-muted-foreground">
          {archived ? (
            "Archived Task"
          ) : entry.state === "accepted" || entry.state === "rejected" ? (
            <ReviewDecisionStamp approved={entry.state === "accepted"} />
          ) : (
            <StateStamp state={entry.state} compact />
          )}
        </span>
      }
      summary={error && <Notice className="mt-3">{error}</Notice>}
      queue={queue}
      position={position}
      onGo={goTo}
      actions={
        !archived && (
          <fieldset
            className="flex min-w-0 flex-wrap items-center justify-end gap-2"
            aria-label="Task Review"
          >
            {entry.state !== "rejected" && <RejectButton disabled={!!busy} onClick={reject} />}
            {entry.state !== "accepted" && (
              <Button
                variant="primary"
                size="small"
                disabled={!!busy}
                title="Approve (A)"
                aria-keyshortcuts="A"
                onClick={approve}
              >
                Approve
              </Button>
            )}
          </fieldset>
        )
      }
    >
      <TaskView
        key={entry.id}
        source={source}
        row={{ id: entry.id, name: title }}
        evidence={<CaseEvidence entry={entry} />}
      />
    </TaskPageShell>
  );
}
