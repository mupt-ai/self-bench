import { attemptCounts } from "../../../../src/code-review/counts";
import type {
  ReviewCandidate,
  ReviewRun,
  ValidationBenchRun,
} from "../../../../src/code-review/store";
import { DataTable } from "../primitives/ui";
import { caseLabel } from "./CaseRow";

const usd = (cost: number | null) => (cost === null ? "Unknown" : `$${cost.toFixed(4)}`);
const verdicts = {
  hit: "Hit",
  near_miss: "Near Miss",
  novel: "Novel",
  false_positive: "False Positive",
  unjudged: "Unjudged",
  duplicate: "Duplicate",
};
export function ArchivedResults({
  runs,
  cases,
}: {
  runs: Exclude<ReviewRun, ValidationBenchRun>[];
  cases: ReviewCandidate[];
}) {
  const counts = attemptCounts(runs);
  const caseOf = (run: ReviewRun) => {
    const found = cases.find((each) => each.id === run.caseId);
    return found ? caseLabel(found) : run.caseId.slice(0, 8);
  };
  return (
    <section className="space-y-3">
      <p className="text-sm">
        Recent Attempts Scored: {counts.scored}/{counts.attempts} · Invalid Responses:{" "}
        {counts.invalidResponses} · Review Failures: {counts.reviewFailures} · Grading Failures:{" "}
        {counts.gradingFailures}
      </p>
      <div className="overflow-x-auto">
        <DataTable>
          <thead>
            <tr>
              {[
                "Reviewer",
                "Case",
                "Recall",
                "False Positives",
                "Novel",
                "Unjudged",
                "Latency",
                "Review Cost",
                "Judge Cost",
              ].map((h) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {runs.map((run) => {
              const { id, reviewer, context, score, gradingCostUsd } = run;
              return score === null ? (
                <tr key={id}>
                  <td>
                    {reviewer} · {context}
                  </td>
                  <td>{caseOf(run)}</td>
                  <td colSpan={4}>
                    {run.failure === "grading" ? "Grading failed" : "Review failed"} · {run.grader}{" "}
                    · {new Date(run.createdAt).toLocaleString()}
                  </td>
                  <td>{(run.latencyMs / 1000).toFixed(1)}s</td>
                  <td>{usd(run.reviewCostUsd)}</td>
                  <td>{usd(gradingCostUsd)}</td>
                </tr>
              ) : (
                <tr key={id}>
                  <td>
                    {reviewer} · {context}
                  </td>
                  <td>{caseOf(run)}</td>
                  <td>
                    {score.matched}/{score.total} ({(score.recall * 100).toFixed(1)}%)
                  </td>
                  <td>{score.confirmedFalsePositives}</td>
                  <td>{score.novel}</td>
                  <td>{score.unjudged}</td>
                  <td>{(score.latencyMs / 1000).toFixed(1)}s</td>
                  <td>{usd(score.costUsd)}</td>
                  <td>{usd(gradingCostUsd)}</td>
                </tr>
              );
            })}
          </tbody>
        </DataTable>
      </div>
      {runs.map(
        ({ id, reviewer, context, grader, createdAt, score }) =>
          score && (
            <details key={id} className="border-t border-border pt-3 text-sm">
              <summary className="cursor-pointer">
                {reviewer} · {context} · {new Date(createdAt).toLocaleString()} ·{" "}
                {score.valid ? `${score.findings.length} findings` : "Invalid response"}
              </summary>
              <p className="my-2 text-muted-foreground">
                Judge: {grader} · {score.protocol}
              </p>
              {score.decisions.map((d) => {
                const f = score.findings[d.finding];
                return (
                  <article
                    key={d.finding}
                    className="my-3 space-y-2 break-words border-l border-border pl-3"
                  >
                    <h3 className="font-medium">
                      {verdicts[d.verdict]} · {f?.path}:{f?.line}
                    </h3>
                    <p>
                      {f?.mechanism} {f?.impact}
                    </p>
                    <p>{f?.evidence}</p>
                    <p className="text-muted-foreground">{d.reason}</p>
                    {d.code && <pre className="overflow-auto bg-muted p-2 text-xs">{d.code}</pre>}
                  </article>
                );
              })}
            </details>
          ),
      )}
    </section>
  );
}
