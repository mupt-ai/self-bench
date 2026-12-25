import { useEffect, useState } from "react";
import type { ReviewCase } from "../../../../src/code-review/history";
import { requestJson } from "../api";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { Button, Notice, PageContent, PageHeader, Select } from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { type Data, useCodeReview } from "./CodeReviewLayout";
import { RegressionStatus } from "./RegressionStatus";
import { StartReviewBatch } from "./StartReviewBatch";
export function ReviewBatchPage() {
  const { base, setData } = useCodeReview();
  const { label } = useEvaluationScope();
  useDocumentTitle(`Batch Generation · ${label} · SelfBench`);
  return (
    <PageContent>
      <PageHeader
        title="Batch Generation"
        description="Scan merged pull requests and review proposed bugs before adding tasks to the dataset."
      />
      <ReviewDataset />
      <RegressionStatus base={base} setData={setData} />
    </PageContent>
  );
}

type DatasetStatus = {
  status: "IDLE" | "RUNNING" | "AWAITING_APPROVAL" | "FAILED" | "COMPLETED";
  id?: string;
  total?: number;
  completed?: number;
  cases?: ReviewCase[];
  outcome?: string;
  summary?: {
    scanned: number;
    candidates: number;
    rejected: { pull: number; reason: string }[];
    failed: number[];
    published?: number;
    declined?: number;
    refused?: number;
  };
};
function ReviewDataset() {
  const { base, setData } = useCodeReview();
  const [state, setState] = useState<DatasetStatus>();

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const url = `${base}/dataset`;
  useEffect(() => {
    if (busy || error) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const result = await requestJson<DatasetStatus>(url);
        if (!live) return;
        setState(result);
        if (result.status === "RUNNING" || result.status === "AWAITING_APPROVAL")
          timer = setTimeout(poll, 10000);
        if (result.outcome === "published") {
          const data = await requestJson<Data>(base);
          if (live) setData(data);
        }
      } catch (e) {
        if (live) setError(e instanceof Error ? e.message : "Could not load dataset.");
      }
    }
    void poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [url, base, setData, busy, error]);
  async function send(action: string, body: unknown) {
    setBusy(true);
    setError("");
    try {
      await requestJson(`${url}${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      setState({ status: "RUNNING" });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Dataset request failed.");
    } finally {
      setBusy(false);
    }
  }
  const summary = state?.summary;
  return (
    <fieldset className="panel min-w-0 space-y-4 p-4" disabled={busy} aria-label="Review Dataset">
      {error && (
        <Notice>
          {error}{" "}
          <Button
            size="small"
            onClick={() => {
              setError("");
            }}
          >
            Refresh
          </Button>
        </Notice>
      )}
      {!error && !state && <p role="status">Loading dataset…</p>}
      {state?.status === "RUNNING" && (
        <p role="status">
          {state.total
            ? `Checked ${state.completed} of ${state.total} pull requests…`
            : "Checking historical pull requests…"}
        </p>
      )}
      {state?.status === "FAILED" && (
        <Notice>
          Dataset generation failed. Check worker configuration and repository access.
        </Notice>
      )}
      {state?.outcome && <p role="status">Dataset {state.outcome}.</p>}
      {summary && (
        <details className="text-sm">
          <summary className="cursor-pointer">
            {summary.scanned} PRs checked · {summary.candidates} with evidence ·{" "}
            {summary.rejected.length} rejected · {summary.failed.length} failed
            {summary.published !== undefined
              ? ` · ${summary.published} cases published · ${summary.refused ?? 0} refused`
              : ""}
          </summary>
          {summary.rejected.map(({ pull, reason }) => (
            <p key={pull}>
              #{pull}: {reason}
            </p>
          ))}
          {summary.failed.map((pull) => (
            <p key={pull}>#{pull}: infrastructure failure, not a rejection.</p>
          ))}
        </details>
      )}
      {state?.status === "AWAITING_APPROVAL" && state.id && (
        <Decide
          key={state.id}
          cases={state.cases ?? []}
          submit={(decision) =>
            send(decision ? "/decide" : "/cancel", { id: state.id, ...decision })
          }
        />
      )}
      {state && ["IDLE", "COMPLETED", "FAILED"].includes(state.status) && (
        <StartReviewBatch start={(body) => send("", body)} />
      )}
    </fieldset>
  );
}

export function Decide({
  cases,
  submit,
}: {
  cases: ReviewCase[];
  submit: (decision?: { accept: string[]; reject: string[] }) => void;
}) {
  const [choices, choose] = useState<Record<string, string>>({});
  if (!cases.length) return <p role="status">Waiting for the run owner to decide.</p>;
  const ids = (choice: string) => cases.filter((c) => choices[c.id] === choice).map((c) => c.id);
  const accept = ids("accept"),
    reject = ids("reject");
  return (
    <section className="space-y-4">
      <h3>Awaiting Approval</h3>
      {cases.map((c) => (
        <article className="space-y-2 border-t border-border py-3 text-sm" key={c.id}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4>
              PR #{c.pullNumber} · {c.headSha.slice(0, 8)} · {c.bugs.length} Proposed{" "}
              {c.bugs.length === 1 ? "Bug" : "Bugs"}
            </h4>
            <Select
              className="w-auto"
              aria-label={`Decision for PR #${c.pullNumber} at ${c.headSha.slice(0, 8)}`}
              value={choices[c.id] ?? ""}
              onChange={(e) => choose({ ...choices, [c.id]: e.target.value })}
            >
              <option value="">Choose a Decision</option>
              <option value="accept">Approve</option>
              <option value="reject">Exclude</option>
            </Select>
          </div>
          {c.bugs.map((bug, i) => (
            <details key={bug.id}>
              <summary className="cursor-pointer break-all">
                {bug.path}:{bug.line} · {c.provenance[i]?.reviewer?.login ?? "Repository History"}
              </summary>
              <pre className="whitespace-pre-wrap break-words py-2">
                {[bug.impact, bug.mechanism, bug.evidence].join("\n\n")}
              </pre>
            </details>
          ))}
        </article>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          disabled={!cases.length || accept.length + reject.length !== cases.length}
          onClick={() => submit({ accept, reject })}
        >
          Submit Decisions ({accept.length} Approved)
        </Button>
        <Button
          onClick={() => {
            if (window.confirm("Discard all pending cases without publishing?")) submit();
          }}
        >
          Discard Dataset
        </Button>
      </div>
    </section>
  );
}
