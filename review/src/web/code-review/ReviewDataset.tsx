import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import type { DatasetStatus } from "../../../../src/generation/review/client";
import { requestJson } from "../api";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { Button, buttonStyles, Notice, PageHeader } from "../primitives/ui";
import { Decide } from "./BatchDecisions";
import { useCodeReview } from "./CodeReviewLayout";
import { type BatchRequest, StartReviewBatch } from "./StartReviewBatch";

const phases = {
  discovery: "Looking for recently merged fixes and reverts…",
  mining: "Tracing fixes back to the pull requests that introduced the bugs…",
  verification: "Checking proposed bugs against the code before and after each change…",
};
const finished = {
  empty: "No pull requests met the evidence requirements. Nothing was added to your dataset.",
  expired: "This batch expired before it was approved. Nothing was added to your dataset.",
  cancelled: "Batch discarded. Nothing was added to your dataset.",
  published: "",
};

export function ReviewDataset() {
  const { base, reload } = useCodeReview();
  const { pages } = useEvaluationScope();
  const [state, setState] = useState<DatasetStatus | "submitting">();
  const [setup, setSetup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [readError, setReadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const posting = useRef(false);
  const seen = useRef("");
  const url = `${base}/dataset`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh intentionally starts a new status read.
  useEffect(() => {
    if (busy) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const result = await requestJson<DatasetStatus>(url);
        if (!live) return;
        setState(result);
        setReadError("");
        if (result.status === "RUNNING" || result.status === "AWAITING_APPROVAL")
          timer = setTimeout(poll, 3000);
        if (
          result.status === "COMPLETED" &&
          result.outcome === "published" &&
          seen.current !== result.id
        ) {
          await reload();
          if (live) seen.current = result.id ?? "";
        }
      } catch (cause) {
        if (!live) return;
        setReadError(cause instanceof Error ? cause.message : "Could not check the batch.");
        timer = setTimeout(poll, 5000);
      }
    }
    void poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [url, reload, busy, refresh]);

  async function send(action: string, body: unknown) {
    if (posting.current) return;
    posting.current = true;
    setBusy(true);
    setActionError("");
    try {
      await requestJson(`${url}${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      setState("submitting");
      setSetup(false);
    } finally {
      posting.current = false;
      setBusy(false);
      setRefresh((value) => value + 1);
    }
  }
  const handleError = (cause: unknown) =>
    setActionError(cause instanceof Error ? cause.message : "Could not update the batch.");
  const start = (body: BatchRequest) => void send("", body).catch(handleError);
  const batch = state === "submitting" ? undefined : state;
  const canStart = batch && ["IDLE", "COMPLETED", "FAILED"].includes(batch.status);
  const summary = batch?.status === "COMPLETED" ? batch.summary : undefined;
  const published =
    summary && "published" in summary && typeof summary.published === "number"
      ? summary.published
      : 0;
  const refused =
    summary && "refused" in summary && typeof summary.refused === "number" ? summary.refused : 0;
  const outcome = batch?.status === "COMPLETED" ? batch.outcome : undefined;
  return (
    <>
      <PageHeader
        title="Dataset"
        description="Trace recent fixes and reverts to the pull requests that introduced the bugs. Compare the code before and after each change, then approve verified tasks before running a review."
      >
        <Button
          variant="primary"
          size="small"
          disabled={!canStart || busy || !!readError}
          onClick={() => {
            setActionError("");
            setSetup(true);
          }}
        >
          Generate Batch
        </Button>
      </PageHeader>
      {readError && (
        <Notice className="mb-4">
          {readError}
          <Button size="small" onClick={() => setRefresh((value) => value + 1)}>
            Refresh
          </Button>
        </Notice>
      )}
      {actionError && !setup && <Notice className="mb-4">{actionError}</Notice>}
      {!batch && !readError && (
        <p role="status" className="mb-4 text-sm">
          Checking for a batch…
        </p>
      )}
      {batch?.status === "RUNNING" && (
        <section className="panel mb-4 space-y-2 p-4" aria-label="Batch Progress">
          <h2 className="font-medium">Batch in Progress</h2>
          <p role="status" className="text-sm text-muted-foreground">
            {phases[batch.phase]}
            {batch.total ? ` ${batch.completed} of ${batch.total} checked.` : ""}
          </p>
          {!!batch.total && (
            <progress
              aria-label="Pull Requests Checked"
              className="h-2 w-full accent-brand"
              max={batch.total}
              value={batch.completed}
            />
          )}
        </section>
      )}
      {batch?.status === "FAILED" && (
        <Notice className="mb-4">
          Batch generation failed. Nothing was added to your dataset.
        </Notice>
      )}
      {outcome === "published" && (
        <Notice tone="success" className="mb-4">
          {published} approved {published === 1 ? "task" : "tasks"} added to your dataset.
          {published > 0 && (
            <Link className={buttonStyles.secondary} to={`${pages}/run`}>
              Open Run
            </Link>
          )}
        </Notice>
      )}
      {outcome && finished[outcome] && (
        <Notice tone="info" className="mb-4">
          {finished[outcome]}
        </Notice>
      )}
      {summary && (
        <details className="panel mb-4 text-sm">
          <summary className="cursor-pointer px-4 py-3 font-medium">Batch Summary</summary>
          <div className="space-y-2 border-t border-border p-4 text-muted-foreground">
            <p>
              {summary.scanned} follow-up PRs checked · {summary.candidates} proposed ·{" "}
              {summary.rejected.length} did not qualify · {summary.failed.length} could not be
              checked
            </p>
            {summary.rejected.map(({ pull, reason }) => (
              <p key={`${pull}-${reason}`}>
                #{pull}: {reason}
              </p>
            ))}
            {summary.failed.map((pull) => (
              <p key={pull}>#{pull}: could not be checked.</p>
            ))}
            {summary.stopped && (
              <p>
                Verification stopped early because of spending limits, unavailable access, or a
                model request that could not be checked.
              </p>
            )}
            {refused > 0 && (
              <p>
                {refused} approval decisions could not be saved. Refresh the dataset before
                retrying.
              </p>
            )}
          </div>
        </details>
      )}
      {batch?.status === "AWAITING_APPROVAL" && (
        <Decide
          key={batch.id}
          cases={batch.cases}
          busy={busy}
          submit={(decision) =>
            void send("/decide", { id: batch.id, ...decision }).catch(handleError)
          }
          discard={() => send("/cancel", { id: batch.id })}
        />
      )}
      {setup && (
        <StartReviewBatch
          close={() => setSetup(false)}
          start={start}
          busy={busy}
          error={actionError}
        />
      )}
    </>
  );
}
