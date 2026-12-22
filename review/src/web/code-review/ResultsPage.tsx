import { useState } from "react";
import { Link } from "react-router";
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
import { caseLabel } from "./CaseRow";
import { useCodeReview } from "./CodeReviewLayout";
import { ReviewResults } from "./ReviewResults";

/** Every review of the repository's cases, or of one case. */
export function CodeReviewResultsPage() {
  const { label, pages } = useEvaluationScope();
  const { data, error } = useCodeReview();
  useDocumentTitle(`Results · ${label} · Code Review · SelfBench`);
  const [caseId, setCaseId] = useState("");
  const reviewed = data?.cases.filter((each) => data.runs.some((run) => run.caseId === each.id));
  return (
    <PageContent className="space-y-6 pb-12">
      <PageHeader title="Results" description="How many known bugs each reviewer found.">
        {!!reviewed?.length && (
          <Select
            aria-label="Case"
            className="w-auto max-w-full"
            value={caseId}
            onChange={(e) => setCaseId(e.target.value)}
          >
            <option value="">All Cases</option>
            {reviewed.map((each) => (
              <option key={each.id} value={each.id}>
                {caseLabel(each)}
              </option>
            ))}
          </Select>
        )}
      </PageHeader>
      {error && <Notice>{error}</Notice>}
      {!data ? (
        !error && <p role="status">Loading results…</p>
      ) : data.runs.length ? (
        <ReviewResults
          runs={data.runs.filter((run) => !caseId || run.caseId === caseId)}
          cases={data.cases}
        />
      ) : (
        <EmptyState
          title="No Reviews Yet"
          action={
            <Link className={buttonStyles.primary} to={`${pages}/run`}>
              Run Review
            </Link>
          }
        >
          Run a reviewer on an approved case to see what it finds.
        </EmptyState>
      )}
    </PageContent>
  );
}
