import { useState } from "react";
import { Link } from "react-router";
import { VALIDATIONBENCH_PROTOCOL } from "../../../../src/code-review/scoring";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import {
  buttonStyles,
  EmptyState,
  Notice,
  PageContent,
  PageHeader,
  Select,
} from "../primitives/ui";
import { useDocumentTitle } from "../session";
import { ArchivedResults } from "./ArchivedResults";
import { caseLabel } from "./CaseRow";
import { useCodeReview } from "./CodeReviewLayout";
import { ReviewResults } from "./ReviewResults";

/** Every review of the repository's cases, or of one case. */
export function CodeReviewResultsPage() {
  const { label, pages } = useEvaluationScope();
  const { data, error } = useCodeReview();
  useDocumentTitle(`Results · ${label} · Code Review · SelfBench`);
  const [caseId, setCaseId] = useState("");
  const visible = data?.runs.filter((run) => !caseId || run.caseId === caseId) ?? [];
  const scored = visible.filter((run) => run.protocol === VALIDATIONBENCH_PROTOCOL);
  const archived = visible.filter((run) => run.protocol === undefined);
  const reviewed = data?.cases.filter((each) => data.runs.some((run) => run.caseId === each.id));
  return (
    <PageContent className="pb-12">
      <PageHeader
        title="Results"
        className="mb-5"
        description="Compare F1, recall, and precision across reviewers."
      >
        {!!reviewed?.length && (
          <Select
            aria-label="Task"
            className="w-auto max-w-full"
            value={caseId}
            onChange={(e) => setCaseId(e.target.value)}
          >
            <option value="">All Tasks</option>
            {reviewed.map((each) => (
              <option key={each.id} value={each.id}>
                {caseLabel(each)}
              </option>
            ))}
          </Select>
        )}
      </PageHeader>
      <div className="space-y-5">
        {error && <Notice>{error}</Notice>}
        {data?.runsTruncated && (
          <Notice tone="info">
            Only the 100 most recent attempts are shown. Scores cover these attempts, not the entire
            dataset.
          </Notice>
        )}
        {!data ? (
          !error && <p role="status">Loading results…</p>
        ) : (
          <>
            {scored.length ? (
              <ReviewResults runs={scored} cases={data.cases} />
            ) : (
              <EmptyState
                title="No Current Results"
                action={
                  <Link className={buttonStyles.primary} to={`${pages}/run`}>
                    Open Run
                  </Link>
                }
              >
                Run a review on an approved task to see its F1, recall, and precision.
              </EmptyState>
            )}
            {!!archived.length && (
              <details className="panel text-sm">
                <summary className="cursor-pointer px-4 py-3 font-medium">
                  Archived Results ({archived.length})
                </summary>
                <div className="space-y-3 border-t border-border p-4">
                  <p className="text-muted-foreground">
                    These reviews used an older scoring method. They do not count toward current
                    results.
                  </p>
                  <ArchivedResults runs={archived} cases={data.cases} />
                </div>
              </details>
            )}
          </>
        )}
      </div>
    </PageContent>
  );
}
