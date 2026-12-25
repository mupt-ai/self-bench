import { useMemo, useRef } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import type { TaskSource } from "../../sources/types";
import type { TaskFiles } from "../../types";
import { requestJson } from "../api";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { GitHubMark } from "../primitives/GitHubMark";
import { pageGutter } from "../primitives/layout";
import { Breadcrumbs, Button, buttonStyles, Notice, PageFrame } from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { QueueNav } from "../task/QueueNav";
import { useDecisionKeys } from "../task/ReviewBar";
import { queuePosition, readQueue } from "../task/review-queue";
import { StateStamp } from "../task/state";
import { TaskSkeleton } from "../task/TaskSkeleton";
import { TaskView } from "../task/TaskView";
import { CaseEvidence, caseLabel } from "./CaseRow";
import { useCodeReview } from "./CodeReviewLayout";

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
    if (!entry || busy || deciding.current) return;
    if (entry.state === (action === "approve" ? "accepted" : "rejected")) return;
    deciding.current = true;
    const body = action === "approve" ? { revision: entry.revision } : {};
    void act(action, { caseId: entry.id, ...body }).finally(() => {
      deciding.current = false;
    });
  };
  const approve = () => decide("approve");
  const reject = () => decide("reject");
  useDecisionKeys(!!entry, approve, reject);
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
  const position = queue && queuePosition(queue, { taskId, runId: entry.headSha });
  return (
    <div className="grid h-full min-h-0 min-w-0 flex-none grid-cols-1 grid-rows-[auto_minmax(0,1fr)] overflow-hidden">
      <header
        className={`flex flex-wrap items-start justify-between gap-4 border-b border-border bg-background py-5 ${pageGutter}`}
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
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
            <StateStamp state={entry.state} />
          </div>
          {error && <Notice className="mt-3">{error}</Notice>}
        </div>
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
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
          {entry.state === "accepted" && (
            <a className={buttonStyles.secondary} href={`${base}/${entry.id}.tar.gz`}>
              Download Dataset
            </a>
          )}
          {entry.state !== "rejected" && (
            <Button variant="destructive" disabled={!!busy} title="Reject (R)" onClick={reject}>
              Reject
            </Button>
          )}
          {entry.state !== "accepted" && (
            <Button variant="primary" disabled={!!busy} title="Approve (A)" onClick={approve}>
              Approve
            </Button>
          )}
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
