import { useCallback, useEffect, useRef, useState } from "react";
import { requestJson } from "../../shared/api/client";
import { checkSessionExpired } from "../../shared/lib/session-expired";

export type RunJob = {
  id: string;
  status: "queued" | "running" | "completed" | "failed";
  caseId: string;
  reviewer: string;
  progress?: { index: number; total: number };
  createdAt: string;
  updatedAt: string;
  result?: unknown;
  error?: string;
  budgetUsd?: number;
  knownCostUsd?: number;
  totalCostUsd?: number | null;
};

function readPending(key: string): Record<string, unknown> | null {
  try {
    const value = window.sessionStorage.getItem(key);
    const parsed = value ? JSON.parse(value) : null;
    return parsed && typeof parsed.requestId === "string" ? parsed : null;
  } catch {
    return null;
  }
}

function savePending(key: string, value: Record<string, unknown> | null) {
  try {
    if (value) window.sessionStorage.setItem(key, JSON.stringify(value));
    else window.sessionStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

class RejectedStart extends Error {}

async function postRun(url: string, body: Record<string, unknown>) {
  const response = await fetch(url, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  checkSessionExpired(response);
  if (response.ok) return response.json() as Promise<{ run: RunJob }>;
  let message = "";
  try {
    const result = (await response.json()) as { error?: unknown };
    if (typeof result.error === "string") message = result.error;
  } catch {
    // An unstructured response is not proof that a start was rejected.
  }
  if (message && [400, 403, 404, 409].includes(response.status)) throw new RejectedStart(message);
  throw new Error(message || `Could not confirm the review start (${response.status}).`);
}

export function useReviewRunJobs(base: string, reload: () => Promise<void>) {
  const [jobs, setJobs] = useState<RunJob[]>();
  const [error, setError] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [starting, setStarting] = useState(false);
  const key = `code-review-pending:${base}`;
  const [initialPending] = useState(() => readPending(key));
  const [startError, setStartError] = useState(
    initialPending ? "The previous start was not confirmed." : "",
  );
  const [rejection, setRejection] = useState("");
  const pending = useRef<Record<string, unknown> | null>(initialPending);
  const posting = useRef(false);
  const completed = useRef(new Set<string>());
  const url = `${base}/run`;
  useEffect(() => {
    if (starting) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const listing = await requestJson<{ runs: RunJob[] }>(url);
        const runs = await Promise.all(
          listing.runs.map(async (run) =>
            run.status === "queued" || run.status === "running"
              ? (await requestJson<{ run: RunJob }>(`${url}/${encodeURIComponent(run.id)}`)).run
              : run,
          ),
        );
        if (!live) return;
        if (pending.current && runs.some((run) => run.id === pending.current?.requestId)) {
          pending.current = null;
          savePending(key, null);
          setStartError("");
          setConfirmed(true);
        }
        // Keep the live row visible until its replacement scores are available.
        if (runs[0]?.status !== "completed") setJobs(runs);
        // A completed result is persisted. Refresh the shared results, including after a reload.
        const unseen = runs.filter(
          (run) => run.status === "completed" && !completed.current.has(run.id),
        );
        if (unseen.length) {
          await reload();
          if (!live) return;
          for (const run of unseen) completed.current.add(run.id);
        }
        if (runs[0]?.status === "completed") setJobs(runs);
        setError("");
        timer = setTimeout(poll, 3000);
      } catch (cause) {
        if (!live) return;
        setError(cause instanceof Error ? cause.message : "Could not check the review.");
        timer = setTimeout(poll, 5000);
      }
    }
    void poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [url, reload, starting, key]);

  const send = useCallback(
    async (body?: Record<string, unknown>) => {
      if (posting.current) return;
      if (body) {
        if (pending.current) return;
        pending.current = { ...body, requestId: crypto.randomUUID() };
      }
      if (!pending.current) return;
      if (!savePending(key, pending.current)) {
        setStartError("Browser session storage is unavailable; the review was not started.");
        return;
      }
      posting.current = true;
      setStarting(true);
      setStartError("");
      setRejection("");
      try {
        const { run } = await postRun(url, pending.current);
        pending.current = null;
        savePending(key, null);
        setConfirmed(true);
        setJobs((current) => [run, ...(current ?? []).filter((job) => job.id !== run.id)]);
      } catch (cause) {
        if (body && cause instanceof RejectedStart) {
          pending.current = null;
          savePending(key, null);
          setRejection(cause.message);
        } else {
          setStartError(cause instanceof Error ? cause.message : "Could not start the review.");
        }
      } finally {
        posting.current = false;
        setStarting(false);
      }
    },
    [url, key],
  );
  return {
    jobs,
    error,
    confirmed,
    starting,
    startError,
    rejection,
    start: send,
    retry: () => send(),
  };
}
