import { useMemo } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import type { TaskSource } from "../../sources/types";
import type { TaskFiles } from "../../types";
import { requestJson } from "../api";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { pageGutter } from "../primitives/layout";
import { Breadcrumbs, Button, buttonStyles, Notice, PageFrame } from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { QueueNav } from "../task/QueueNav";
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
              className="hover:underline"
              target="_blank"
              rel="noreferrer"
              href={`https://github.com/${label}/pull/${entry.pullNumber}`}
            >
              {title}
            </a>
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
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
          <StateStamp state={entry.state} />
          {entry.state !== "rejected" && (
            <Button
              variant="destructive"
              disabled={!!busy}
              onClick={() => void act("reject", { caseId: entry.id })}
            >
              Reject
            </Button>
          )}
          {entry.state !== "accepted" ? (
            <Button
              variant="primary"
              disabled={!!busy}
              onClick={() => void act("approve", { caseId: entry.id, revision: entry.revision })}
            >
              Approve
            </Button>
          ) : (
            <a className={buttonStyles.secondary} href={`${base}/${entry.id}.tar.gz`}>
              Download Dataset
            </a>
          )}
        </div>
        {error && <Notice>{error}</Notice>}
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
