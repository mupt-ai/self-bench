import { useMemo, useRef } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { requestJson } from "../../shared/api/client";
import type { TaskFiles } from "../../shared/lib/types";
import { pageGutter } from "../../shared/ui/layout";
import { Breadcrumbs, Button, Notice, PageFrame } from "../../shared/ui/ui";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { GitHubMark } from "../primitives/GitHubMark";
import { useDocumentTitle } from "../session";
import type { TaskSource } from "../sources/types";
import { QueueNav } from "../task/QueueNav";
import { RejectButton, useDecisionKeys } from "../task/ReviewBar";
import { queuePosition, readQueue } from "../task/review-queue";
import { StateStamp } from "../task/state";
import { TaskSkeleton } from "../task/TaskSkeleton";
import { TaskView } from "../task/TaskView";
import { CaseEvidence, caseLabel } from "./CaseRow";
import { useCodeReview } from "./CodeReviewLayout";
import { isCurrentReview } from "./protocol";

export function ReviewTaskPage() {
  const { taskId = "" } = useParams();
  const { search, state } = useLocation();
  const navigate = useNavigate();
  const queue = readQueue(state);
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
      loadFiles: (id) => requestJson<TaskFiles>(`${base}/${id}/files`),
    }),
    [base, label, taskId, title],
  );
  // Two quick presses of a shortcut land before `busy` re-renders; the ref drops the second.
  const deciding = useRef(false);
  const decide = (action: "approve" | "reject") => {
    if (!entry || !isCurrentReview(entry) || busy || deciding.current) return;
    if (entry.state === (action === "approve" ? "accepted" : "rejected")) return;
    deciding.current = true;
    const body = action === "approve" ? { revision: entry.revision } : {};
    void act(action, { caseId: entry.id, ...body }).finally(() => {
      deciding.current = false;
    });
  };
  const approve = () => decide("approve");
  const reject = () => decide("reject");
  useDecisionKeys(!!entry && isCurrentReview(entry), approve, reject);
  if (!data && !error)
    return <TaskSkeleton fullName={label} pages={back} parent={parent} taskId={taskId} />;
  if (!entry)
    return (
      <PageFrame>
        <Notice>
          {error || "Task not found."} <Link to={back}>Back to Dataset</Link>
        </Notice>
      </PageFrame>
    );
  const archived = !isCurrentReview(entry);
  const position = queue && queuePosition(queue, { taskId, runId: entry.headSha });
  return (
    <div className="grid h-full min-h-0 min-w-0 flex-none grid-cols-1 grid-rows-[auto_minmax(0,1fr)] overflow-hidden">
      <header
        className={`grid min-w-0 gap-3 border-b border-border bg-background py-4 ${pageGutter}`}
      >
        <div className="min-w-0">
          <Breadcrumbs items={[parent, { label, to: back, mono: true }, { label: "Task" }]} />
          <h1 className="text-xl leading-7 font-medium wrap-anywhere">
            <a
              className="group hover:underline hover:underline-offset-4"
              target="_blank"
              rel="noreferrer"
              href={`https://github.com/${label}/pull/${entry.pullNumber}`}
            >
              {title}
              <GitHubMark className="ml-2 inline size-4 align-[-0.125em] text-faint group-hover:text-foreground" />
            </a>
          </h1>
          {error && <Notice className="mt-3">{error}</Notice>}
        </div>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-6 gap-y-2">
          {queue && position && (
            <QueueNav
              queue={queue}
              position={position}
              onGo={(task) =>
                navigate(`${pages}/tasks/${encodeURIComponent(task.taskId)}${search}`, {
                  state: { queue },
                  replace: true,
                })
              }
            />
          )}
          <fieldset
            className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2"
            aria-label="Task Review"
          >
            <span role="status" className="mr-1 inline-flex">
              {archived ? "Archived Task" : <StateStamp state={entry.state} compact />}
            </span>
            {!archived && entry.state !== "rejected" && (
              <RejectButton disabled={!!busy} onClick={reject} />
            )}
            {!archived && entry.state !== "accepted" && (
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
        </div>
      </header>
      <TaskView
        key={entry.id}
        source={source}
        row={{ id: entry.id, name: title }}
        evidence={<CaseEvidence entry={entry} />}
      />
    </div>
  );
}
