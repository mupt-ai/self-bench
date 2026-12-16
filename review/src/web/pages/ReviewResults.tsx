import type { ReviewRun } from "../../../../src/code-review/store";
import { DataTable } from "../primitives/ui";

const usd = (cost: number | null) => (cost === null ? "Unknown" : `$${cost.toFixed(4)}`);
const verdicts = {
  hit: "Hit",
  near_miss: "Near Miss",
  novel: "Novel",
  false_positive: "False Positive",
  unjudged: "Unjudged",
  duplicate: "Duplicate",
};
export function ReviewResults({ runs }: { runs: ReviewRun[] }) {
  return (
    <section className="space-y-3">
      <h2 className="font-medium">Case Results</h2>
      {!runs.length ? (
        <p className="text-sm text-muted-foreground">No reviews for this case yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <DataTable>
            <thead>
              <tr>
                {[
                  "Reviewer",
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
              {runs.map(({ id, reviewer, context, score, gradingCostUsd }) => (
                <tr key={id}>
                  <td>
                    {reviewer} · {context}
                  </td>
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
              ))}
            </tbody>
          </DataTable>
        </div>
      )}
      {runs.map(({ id, reviewer, context, grader, createdAt, score }) => (
        <details key={id} className="border-t border-border pt-3 text-sm">
          <summary className="cursor-pointer">
            {reviewer} · {context} · {new Date(createdAt).toLocaleString()} ·{" "}
            {score.valid ? `${score.findings.length} findings` : "Invalid response"}
          </summary>
          <p className="my-2 text-muted-foreground">Judged by {grader}</p>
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
              </article>
            );
          })}
        </details>
      ))}
    </section>
  );
}
