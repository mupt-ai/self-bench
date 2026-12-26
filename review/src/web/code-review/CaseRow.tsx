import type { ReviewCase } from "../../../../src/code-review/history";

export const caseLabel = (entry: ReviewCase) =>
  `PR #${entry.pullNumber}${entry.bugs[0] ? ` · ${entry.bugs[0].path}` : ""}`;

const severity = { P0: "Critical", P1: "Severe", P2: "Minor" };

export function CaseEvidence({ entry }: { entry: ReviewCase }) {
  const verification = entry.validation;
  return (
    <div className="min-w-0 space-y-4 border-t border-border px-4 py-4 text-sm">
      <dl className="grid gap-2 sm:grid-cols-2">
        <div>
          <dt className="text-xs text-muted-foreground">Before the Change</dt>
          <dd className="font-mono text-xs wrap-anywhere">{entry.baseSha}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Just Before Merge</dt>
          <dd className="font-mono text-xs wrap-anywhere">{entry.headSha}</dd>
        </div>
      </dl>
      {entry.bugs.map((bug, index) => {
        const proof = entry.provenance[index];
        return (
          <article className="space-y-2 border-t border-border pt-3 wrap-anywhere" key={bug.id}>
            <h3 className="font-medium">
              {bug.severity && `${severity[bug.severity]} (${bug.severity}) · `}
              <span className="font-mono text-xs">
                {bug.path}:{bug.line}
              </span>
            </h3>
            <p>{bug.impact}</p>
            <p>{bug.mechanism}</p>
            <p className="whitespace-pre-wrap text-muted-foreground">{bug.evidence}</p>
            {!verification && proof && (
              <div className="space-y-1 text-xs text-muted-foreground">
                <p>
                  Related PR #{proof.fixPullNumber}
                  {proof.reviewer && ` · ${proof.reviewer.login}`}
                </p>
                {proof.regression?.tests.map((id) => (
                  <div className="font-mono" key={id}>
                    {id}
                  </div>
                ))}
              </div>
            )}
            {verification?.bugs[bug.id]?.votes.map((vote) => (
              <details className="border border-border" key={vote.model}>
                <summary className="cursor-pointer px-3 py-2 text-muted-foreground">
                  {vote.model} · {vote.regression ? "Verified" : "Not Verified"}
                </summary>
                <dl className="space-y-2 border-t border-border p-3">
                  <div>
                    <dt className="font-medium">Trigger</dt>
                    <dd>{vote.trigger}</dd>
                  </div>
                  <div>
                    <dt className="font-medium">Before the Change</dt>
                    <dd>{vote.prior}</dd>
                  </div>
                  <div>
                    <dt className="font-medium">After the Change</dt>
                    <dd>{vote.head}</dd>
                  </div>
                  {!!vote.followups.length && (
                    <div>
                      <dt className="font-medium">Related Fixes</dt>
                      <dd>{vote.followups.map((pull) => `#${pull}`).join(", ")}</dd>
                    </div>
                  )}
                  {vote.anchor && (
                    <div>
                      <dt className="font-medium">Code Evidence</dt>
                      <dd className="font-mono text-xs">
                        {vote.anchor.path}: {vote.anchor.quote}
                      </dd>
                    </div>
                  )}
                </dl>
              </details>
            ))}
          </article>
        );
      })}
      {verification?.followups.map(({ proof, context, patch }) => (
        <details className="border border-border" key={proof.fixPullNumber}>
          <summary className="cursor-pointer px-3 py-2 font-medium">
            {proof.method === "revert" ? "Revert" : "Follow-up Fix"} #{proof.fixPullNumber}
          </summary>
          <div className="space-y-2 border-t border-border p-3">
            <p className="whitespace-pre-wrap wrap-anywhere">{context}</p>
            <pre className="whitespace-pre-wrap bg-muted p-2 text-xs wrap-anywhere">{patch}</pre>
          </div>
        </details>
      ))}
    </div>
  );
}
