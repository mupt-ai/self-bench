import type { ReviewCandidate } from "../../../../src/code-review/store";

export const SOURCES = { mixed: "Both Sources", incident: "Bug Fix", comment: "Review Comment" };
const CONFIDENCE = { high: "High Confidence", medium: "Medium Confidence" };

/** What a case is called wherever one is listed or picked. */
export const caseLabel = (entry: ReviewCandidate) =>
  `PR #${entry.pullNumber} · ${entry.bugs[0]?.path ?? SOURCES[entry.source]}`;

export function CaseEvidence({ entry }: { entry: ReviewCandidate }) {
  return (
    <div className="overflow-auto text-sm space-y-4 border-t border-border px-4 py-4">
      <p className="break-all font-mono text-xs text-muted-foreground">
        {entry.baseSha} → {entry.headSha}
      </p>
      {entry.bugs.map((bug, i) => (
        <article className="space-y-1 whitespace-pre-wrap break-words" key={bug.id}>
          <h3 className="font-medium">
            {bug.path}:{bug.line} · Fixed in PR #{entry.provenance[i]?.fixPullNumber} ·{" "}
            {CONFIDENCE[entry.confidence]}
          </h3>
          {entry.provenance[i]?.regression?.tests.map((id) => (
            <div className="break-all font-mono text-xs" key={id}>
              {id}
            </div>
          ))}
          <p>{bug.mechanism}</p>
          <p>{bug.impact}</p>
          <pre className="overflow-auto bg-muted p-2 text-xs">{bug.evidence}</pre>
        </article>
      ))}
    </div>
  );
}
