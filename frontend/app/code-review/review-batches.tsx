import {
  type OriginalPull,
  type ReviewBatch,
  reviewBatchFinished,
} from "../../../src/code-review/batch";
import type { ReviewCandidate } from "../../../src/code-review/store";
import { requestJson } from "../../shared/api/client";
import { EmptyState, Notice, SectionHeader } from "../../shared/ui/ui";
import { CancelBatch } from "../batches/CancelBatch";
import {
  type BatchSource,
  type BatchTaskRow,
  type BatchView,
  batchSource,
} from "../batches/source";
import { GhostDiscovery } from "../primitives/ghosts";
import { caseLabel } from "./CaseRow";

const phases: Record<ReviewBatch["phase"], Pick<BatchView, "phase" | "phaseLabel">> = {
  queued: { phase: "queued" },
  discovery: { phase: "discovering", phaseLabel: "Finding Fixes" },
  mining: { phase: "discovering", phaseLabel: "Tracing Fixes" },
  verification: { phase: "authoring", phaseLabel: "Verifying" },
  complete: { phase: "complete" },
  failed: { phase: "failed" },
  cancelled: { phase: "cancelled" },
};
const order: OriginalPull["status"][] = ["checking", "queued", "failed", "rejected", "task"];

/** A repository's Code Review batches: later fixes traced to the pull requests they correct. */
export function reviewBatches({
  base,
  pages,
  label,
  cases,
}: {
  /** The repository's Code Review API. */
  base: string;
  pages: string;
  label: string;
  /** The dataset's tasks, which say what each verified pull request became. */
  cases: readonly ReviewCandidate[];
}): BatchSource {
  const post = (path: string) =>
    requestJson(`${base}/batches/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
  function row(original: OriginalPull, finished: boolean): BatchTaskRow {
    const title = `PR #${original.pull}`;
    const entry = cases.find((item) => item.id === original.caseId);
    if (original.status === "task" && original.caseId)
      return {
        key: title,
        title: entry ? caseLabel(entry) : title,
        to: `${pages}/tasks/${original.caseId}`,
        task: { runId: "", taskId: original.caseId },
        ...(entry && { stage: `${entry.bugs.length} ${entry.bugs.length === 1 ? "Bug" : "Bugs"}` }),
        result: "Verified",
        tone: "success",
      };
    if (original.status === "rejected")
      return { key: title, title, note: original.reason ?? "", result: "Did Not Qualify" };
    if (original.status === "failed")
      return { key: title, title, result: "Failed", tone: "failure" };
    if (finished) return { key: title, title, result: "Stopped" };
    return original.status === "checking"
      ? { key: title, title, result: "Checking", tone: "running" }
      : { key: title, title, result: "Queued" };
  }
  return batchSource<ReviewBatch>({
    key: `review:${base}`,
    label,
    dataset: pages,
    history: `${pages}/batches`,
    batch: (id) => `${pages}/batches/${id}`,
    emptyHistory: "Generate a batch to find pull requests that introduced bugs.",
    list: async () =>
      (await requestJson<{ batches: ReviewBatch[] }>(`${base}/batches`)).batches.map((status) => ({
        id: status.id,
        startedAt: status.startedAt,
        startedBy: status.startedBy,
        status,
      })),
    status: (id) => requestJson<ReviewBatch>(`${base}/batches/${id}`),
    active: (batch) => !reviewBatchFinished(batch.phase),
    view(entry, batch, refresh) {
      const detail = entry.startedBy ?? "";
      const description = `Started by ${detail}`;
      if (!batch) return { summary: [], detail, description };
      const finished = reviewBatchFinished(batch.phase);
      const count = (status: OriginalPull["status"]) =>
        batch.originals.filter((original) => original.status === status).length;
      const waiting = count("checking") + count("queued");
      const found = batch.originals.length;
      return {
        ...phases[batch.phase],
        summary: [`${found} Found`, `${count("task")} Verified`],
        detail,
        description,
        actions: !finished && (
          <CancelBatch
            key={batch.id}
            cancel={() => post(`${batch.id}/cancel`)}
            onCancelled={refresh}
          />
        ),
        notices: (
          <>
            {batch.phase === "failed" && (
              <Notice className="mb-4">
                This batch stopped unexpectedly. Tasks it had already verified are in the dataset.
              </Notice>
            )}
            {batch.stopped && (
              <Notice tone="info" className="mb-4">
                The batch stopped early because of spending limits, unavailable access, or a model
                request that could not be checked.
              </Notice>
            )}
          </>
        ),
        progress: {
          discovered: `${found} Original ${found === 1 ? "PR" : "PRs"} Found`,
          metrics: [
            ["Verified", count("task"), "text-success"],
            ...(finished
              ? [["Stopped", waiting, ""] as const]
              : [
                  ["Checking", count("checking"), "text-warning"] as const,
                  ["Queued", count("queued"), ""] as const,
                ]),
            ["Did Not Qualify", count("rejected"), ""],
            ["Failed", count("failed"), "text-destructive"],
          ],
        },
        sections: <Discovery label={label} batch={batch} />,
        tasks: {
          rows: [...batch.originals]
            .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status))
            .map((original) => row(original, finished)),
          empty: finished
            ? {
                title: "No Tasks Generated",
                body: "No pull request was traced and verified. Discovery lists why each fix led nowhere.",
              }
            : {
                title: "No Tasks Yet",
                body: "Pull requests appear here as fixes are traced back to them.",
                pending: true,
              },
        },
      };
    },
  });
}

/** Groups the fixes that led nowhere by why, most common first. */
function byReason(skipped: ReviewBatch["skipped"]) {
  const groups = new Map<string, number[]>();
  for (const { pull, reason = "Could not be read" } of skipped)
    groups.set(reason, [...(groups.get(reason) ?? []), pull]);
  return [...groups].sort(([, a], [, b]) => b.length - a.length);
}

/** How the batch found its pull requests: the later fixes it read, and why some led nowhere. */
function Discovery({ label, batch }: { label: string; batch: ReviewBatch }) {
  const finished = reviewBatchFinished(batch.phase);
  const searching = batch.phase === "queued" || batch.phase === "discovery";
  return (
    <section className="mt-6" aria-label="Discovery">
      <SectionHeader title="Discovery">
        <span className="text-xs text-muted-foreground tabular-nums">
          {searching ? "Starting" : `${batch.read}/${batch.fixes} Fixes Read`}
          {batch.originals.length > 0 && ` · ${batch.originals.length} Traced`}
        </span>
      </SectionHeader>
      {batch.skipped.length ? (
        <ul className="panel divide-y divide-border" aria-label="Fixes Not Traced">
          {byReason(batch.skipped).map(([reason, pulls]) => (
            <li key={reason} className="grid gap-1 px-4 py-3">
              <span className="flex items-baseline justify-between gap-3 text-sm">
                <span className="font-medium wrap-anywhere">{reason}</span>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {pulls.length} {pulls.length === 1 ? "Fix" : "Fixes"}
                </span>
              </span>
              <span className="flex flex-wrap gap-x-2 gap-y-0.5 font-mono text-xs text-muted-foreground">
                {pulls.map((pull) => (
                  <a
                    key={pull}
                    className="hover:text-foreground hover:underline"
                    href={`https://github.com/${label}/pull/${pull}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    #{pull}
                  </a>
                ))}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState
          visual={finished ? undefined : <GhostDiscovery />}
          title={
            searching
              ? "Finding Recent Fixes"
              : finished
                ? batch.fixes
                  ? "Every Fix Was Traced"
                  : "No Recent Fixes Found"
                : "Tracing Fixes"
          }
        >
          {searching
            ? "Reading this repository's recently merged fixes and reverts."
            : finished
              ? batch.fixes
                ? "Each fix this batch read led to the pull request that introduced its bug."
                : "This repository has no recently merged fixes or reverts to trace."
              : "Each fix is traced to the pull request that introduced the bug it corrects."}
        </EmptyState>
      )}
    </section>
  );
}
