import { useEffect, useState } from "react";
import type { ReviewCandidate, ReviewRun } from "../../../../src/code-review/store";
import type { CredentialInfo } from "../../../../src/db/credentials";
import type { CatalogModel } from "../../../../src/gateway/catalog";
import { repoPath, requestJson } from "../api";
import { isSandbox } from "../credentials/credential-presentation";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { InfoTooltip } from "../primitives/tooltip";
import {
  Button,
  fieldStyles,
  Input,
  Notice,
  PageContent,
  PageHeader,
  Select,
} from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { useOrg } from "../shell/SiteLayout";
import { RegressionStatus } from "./RegressionStatus";
import { ReviewDataset } from "./ReviewDataset";
import { ModelField } from "./ReviewModelField";
import { ReviewResults } from "./ReviewResults";

export type Data = { cases: ReviewCandidate[]; runs: ReviewRun[] };
export function CodeReviewPage() {
  const { org } = useOrg();
  const { label, url } = useEvaluationScope();
  useDocumentTitle(`Code Review · ${label} · SelfBench`);
  const base = `${repoPath(org.login, label)}/code-review`;
  return <Review key={base} base={base} catalog={url} org={org.login} />;
}
function Review({ base, catalog, org }: { base: string; catalog: string; org: string }) {
  const [data, setData] = useState<Data>();
  const [keys, setKeys] = useState<CredentialInfo[]>([]);
  const [models, setModels] = useState<CatalogModel[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [source, setSource] = useState("both");
  const [prs, setPrs] = useState("");
  const [caseId, setCase] = useState("");
  const [context, setContext] = useState("agent");
  const [reviewer, setReviewer] = useState({ credentialId: "", model: "" });
  const [grader, setGrader] = useState({ credentialId: "", model: "" });
  const [refresh, setRefresh] = useState(0);
  const [report, setReport] = useState("");
  useEffect(() => {
    let live = true;
    const fail = (e: Error) => {
      if (live) setError(e.message);
    };
    requestJson<Data>(base).then((d) => {
      if (live) setData(d);
    }, fail);
    requestJson<{ credentials: CredentialInfo[] }>(
      `/api/orgs/${encodeURIComponent(org)}/credentials`,
    ).then((d) => {
      if (live) setKeys(d.credentials.filter((k) => k.auth === "api-key" && !isSandbox(k.kind)));
    }, fail);
    requestJson<{ models: CatalogModel[] }>(`${catalog}/catalog`).then((d) => {
      if (live) setModels(d.models);
    }, fail);
    return () => {
      live = false;
    };
  }, [base, catalog, org]);
  const selected = data?.cases.find((c) => c.id === caseId) ?? data?.cases[0];
  async function submit(action: "generate" | "run" | "approve" | "reject") {
    setError("");
    setBusy(action);
    try {
      const body =
        action === "generate"
          ? {
              source,
              ...(prs.trim()
                ? {
                    pullNumbers: prs
                      .trim()
                      .split(/[,\s]+/)
                      .map(Number),
                  }
                : {}),
            }
          : action === "run"
            ? { caseId: selected?.id, reviewer, grader, context }
            : {
                caseId: selected?.id,
                revision: action === "approve" ? selected?.revision : undefined,
              };
      const result = await requestJson<{
        cases: { id: string }[];
        rejected: { pullNumber: number; reason: string }[];
      }>(`${base}/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (action === "generate" && source === "regression") {
        setCase("");
        setReport("");
        setRefresh((r) => r + 1);
        return;
      }
      if (action === "generate") {
        setCase(result.cases[0]?.id ?? "");
        setReport(
          [
            `Generated ${result.cases.length} candidates.`,
            ...result.rejected.map((r) => `#${r.pullNumber}: ${r.reason}`),
          ].join("\n"),
        );
      }
      setData(await requestJson<Data>(base));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Code review failed.");
      if (action !== "generate") await requestJson<Data>(base).then(setData, () => {});
    } finally {
      setBusy("");
    }
  }
  return (
    <PageContent className="space-y-6 pb-12">
      <PageHeader
        title="Code Review"
        description="Measure how often a reviewer catches known regressions before the fix or the first round of feedback."
      />
      {error && <Notice>{error}</Notice>}
      {!data ? (
        !error && <p role="status">Loading review cases…</p>
      ) : (
        <>
          <fieldset disabled={!!busy} className="grid items-end gap-3 sm:grid-cols-[1fr_1fr_auto]">
            <label htmlFor="source" className={fieldStyles}>
              Evidence Source
              <Select id="source" value={source} onChange={(e) => setSource(e.target.value)}>
                <option value="dataset">Review Dataset (Temporal)</option>
                <option value="both">Both Static Sources</option>
                <option value="regression">Regression Replay (pytest)</option>
                <option value="incident">Bug Fixes</option>
                <option value="comment">Applied Review Comments</option>
              </Select>
            </label>
            <label htmlFor="prs" className={fieldStyles}>
              <span className="flex items-center gap-1.5">
                PR Numbers{" "}
                <InfoTooltip label="Enter up to ten fix or reviewed PR numbers, separated by commas. Leave blank to scan recent merged PRs." />
              </span>
              <Input
                disabled={source === "dataset"}
                id="prs"
                aria-label="PR Numbers"
                value={prs}
                placeholder="Recent Merged PRs"
                onChange={(e) => setPrs(e.target.value)}
              />
            </label>
            {source !== "dataset" && (
              <Button onClick={() => submit("generate")}>
                {busy === "generate" ? "Generating…" : "Generate Cases"}
              </Button>
            )}
          </fieldset>
          {source === "dataset" && <ReviewDataset base={base} setData={setData} />}
          {source === "regression" && (
            <RegressionStatus key={refresh} base={base} setData={setData} />
          )}
          {report && (
            <p role="status" className="whitespace-pre-wrap text-sm text-muted-foreground">
              {report}
            </p>
          )}
          {!selected ? (
            <p className="border border-border p-6 text-sm">No review cases yet.</p>
          ) : (
            <>
              <div className="space-y-4 border-y border-border py-5">
                <label htmlFor="case" className={fieldStyles}>
                  Review Case
                  <Select
                    id="case"
                    disabled={!!busy}
                    value={selected.id}
                    onChange={(e) => setCase(e.target.value)}
                  >
                    {data.cases.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.state === "accepted"
                          ? "Approved"
                          : c.state === "rejected"
                            ? "Excluded"
                            : "Candidate"}{" "}
                        · #{c.pullNumber} ·{" "}
                        {c.source === "mixed"
                          ? "Both Sources"
                          : c.source === "incident"
                            ? "Bug Fix"
                            : "Review Comment"}{" "}
                        · {c.bugs[0]?.path} · {c.id.slice(0, 8)}
                      </option>
                    ))}
                  </Select>
                </label>
                <details className="text-sm">
                  <summary className="cursor-pointer">
                    Private Evidence · {selected.bugs.length} Proposed{" "}
                    {selected.bugs.length === 1 ? "Bug" : "Bugs"}
                  </summary>
                  <p className="my-2 break-all font-mono text-xs">
                    {selected.baseSha} → {selected.headSha}
                  </p>
                  {selected.bugs.map((bug, i) => (
                    <div className="my-3 space-y-1 whitespace-pre-wrap break-words" key={bug.id}>
                      <strong>
                        {bug.path}:{bug.line} · PR #{selected.provenance[i]?.fixPullNumber} ·{" "}
                        {selected.confidence} confidence
                      </strong>
                      {selected.provenance[i]?.regression?.tests.map((id) => (
                        <div className="break-all font-mono text-xs" key={id}>
                          {id}
                        </div>
                      ))}
                      <p>{bug.mechanism}</p>
                      <p>{bug.impact}</p>
                      <pre className="overflow-auto bg-muted p-2 text-xs">{bug.evidence}</pre>
                    </div>
                  ))}
                  {selected.state === "accepted" && (
                    <a className="underline" href={`${base}/${selected.id}.tar.gz`}>
                      Download Private Harbor Dataset
                    </a>
                  )}
                </details>
                <div className="flex items-center gap-2">
                  <Button
                    disabled={!!busy || selected.state === "accepted"}
                    onClick={() => submit("approve")}
                  >
                    Approve Case
                  </Button>
                  <Button
                    disabled={!!busy || selected.state === "rejected"}
                    onClick={() => submit("reject")}
                  >
                    Exclude Case
                  </Button>
                  <InfoTooltip label="Confidence measures historical linkage, not correctness. Verify each causal claim and exclude unrelated edits or pre-existing bugs." />
                </div>
                {selected.state !== "accepted" ? null : !keys.length ? (
                  <p>No saved model API keys available.</p>
                ) : (
                  <fieldset disabled={!!busy} className="space-y-4">
                    <ModelField
                      name="Reviewer"
                      keys={keys}
                      models={models}
                      value={reviewer}
                      onChange={setReviewer}
                    />
                    <ModelField
                      name="Judge"
                      keys={keys}
                      models={models}
                      value={grader}
                      onChange={setGrader}
                    />
                    <div className="flex flex-wrap items-end gap-3">
                      <label htmlFor="context" className={`${fieldStyles} flex-1`}>
                        Repository Access
                        <Select
                          id="context"
                          value={context}
                          onChange={(e) => setContext(e.target.value)}
                        >
                          <option value="agent">Read-Only Agent · 3 Calls</option>
                          <option value="agent-plus">Deep Review · 8 Calls</option>
                          <option value="files">Diff and Excerpts</option>
                          <option value="diff">Diff Only</option>
                        </Select>
                      </label>
                      <Button
                        variant="primary"
                        disabled={!reviewer.model || !grader.model || !!busy}
                        onClick={() => submit("run")}
                      >
                        {busy === "run" ? "Reviewing…" : "Run Review"}
                      </Button>
                      <InfoTooltip label="The reviewer receives review-time code. A separate judge call receives private evidence and findings. Both use the selected providers and may incur charges." />
                    </div>
                  </fieldset>
                )}
              </div>
              <ReviewResults runs={data.runs.filter((r) => r.caseId === selected.id)} />
            </>
          )}
        </>
      )}
    </PageContent>
  );
}
