import { useState } from "react";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { InfoTooltip } from "../primitives/tooltip";
import {
  Button,
  EmptyState,
  fieldStyles,
  Input,
  Notice,
  PageContent,
  PageHeader,
  SectionHeader,
  Select,
} from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { CaseRow } from "./CaseRow";
import { useCodeReview } from "./CodeReviewLayout";
import { RegressionStatus } from "./RegressionStatus";
import { ReviewDataset } from "./ReviewDataset";

interface Generated {
  cases: { id: string }[];
  rejected: { pullNumber: number; reason: string }[];
}

/** Finds a repository's review cases, known bugs a reviewer should catch, and approves them. */
export function CodeReviewDatasetPage() {
  const { label } = useEvaluationScope();
  const { base, data, setData, error, busy, act } = useCodeReview();
  useDocumentTitle(`Dataset · ${label} · Code Review · SelfBench`);
  const [source, setSource] = useState("both");
  const [prs, setPrs] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [report, setReport] = useState("");
  async function generate() {
    setReport("");
    const numbers = prs.trim();
    const result = await act<Generated>("generate", {
      source,
      ...(numbers ? { pullNumbers: numbers.split(/[,\s]+/).map(Number) } : {}),
    });
    if (!result) return;
    if (source === "regression") setRefresh((r) => r + 1);
    else
      setReport(
        [
          `Found ${result.cases.length} ${result.cases.length === 1 ? "case" : "cases"}.`,
          ...result.rejected.map((r) => `#${r.pullNumber}: ${r.reason}`),
        ].join("\n"),
      );
  }
  return (
    <PageContent className="space-y-6 pb-12">
      <PageHeader
        title="Dataset"
        description="Bugs this repository really shipped or caught in review, for a reviewer to find again."
      />
      {error && <Notice>{error}</Notice>}
      <section className="space-y-4">
        <fieldset
          aria-label="Find Cases"
          disabled={!!busy}
          className="grid items-end gap-3 sm:grid-cols-[1fr_1fr_auto]"
        >
          <label htmlFor="source" className={fieldStyles}>
            Evidence Source
            <Select id="source" value={source} onChange={(e) => setSource(e.target.value)}>
              <option value="both">Bug Fixes and Review Comments</option>
              <option value="incident">Bug Fixes</option>
              <option value="comment">Applied Review Comments</option>
              <option value="dataset">Review Dataset (Temporal)</option>
              <option value="regression">Regression Replay (pytest)</option>
            </Select>
          </label>
          {source !== "dataset" && (
            <>
              <label htmlFor="prs" className={fieldStyles}>
                <span className="flex items-center gap-1.5">
                  PR Numbers{" "}
                  <InfoTooltip label="Enter up to ten fix or reviewed PR numbers, separated by commas. Leave blank to scan recent merged PRs." />
                </span>
                <Input
                  id="prs"
                  aria-label="PR Numbers"
                  value={prs}
                  placeholder="Recent Merged PRs"
                  onChange={(e) => setPrs(e.target.value)}
                />
              </label>
              <Button variant="primary" onClick={generate}>
                {busy === "generate" ? "Finding Cases…" : "Find Cases"}
              </Button>
            </>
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
      </section>
      <section>
        <SectionHeader
          title="Cases"
          description="Confidence measures how well history links the bug to its change, not whether the bug is real. Check each claim, and exclude unrelated edits and bugs that were already there."
        />
        {!data ? (
          !error && <p role="status">Loading cases…</p>
        ) : data.cases.length ? (
          <ul className="panel">
            {data.cases.map((each) => (
              <li key={each.id} className="border-t border-border first:border-t-0">
                <CaseRow
                  entry={each}
                  base={base}
                  busy={!!busy}
                  onDecide={(decision) =>
                    act(decision, {
                      caseId: each.id,
                      revision: decision === "approve" ? each.revision : undefined,
                    })
                  }
                />
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState title="No Cases Yet">
            Find cases in this repository's merged pull requests, then approve the ones to review.
          </EmptyState>
        )}
      </section>
    </PageContent>
  );
}
