import { Link } from "react-router";
import type { ReviewCandidate } from "../../../../src/code-review/store";

import { StateStamp } from "../task/state";

const SOURCES = { mixed: "Both Sources", incident: "Bug Fix", comment: "Review Comment" };
const CONFIDENCE = { high: "High Confidence", medium: "Medium Confidence" };

/** What a case is called wherever one is listed or picked. */
export const caseLabel = (entry: ReviewCandidate) =>
  `PR #${entry.pullNumber} · ${entry.bugs[0]?.path ?? SOURCES[entry.source]}`;

export function CaseRow({ entry, to }: { entry: ReviewCandidate; to: string }) {
  return (
    <Link
      to={to}
      className="flex cursor-pointer flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-sm hover:bg-accent"
    >
      <span className="shrink-0 font-medium">PR #{entry.pullNumber}</span>
      <span className="min-w-0 flex-1 basis-48 truncate font-mono text-[13px] text-muted-foreground">
        {entry.bugs[0]?.path}
      </span>
      <span className="shrink-0 text-muted-foreground">
        {SOURCES[entry.source]} · {entry.bugs.length} {entry.bugs.length === 1 ? "Bug" : "Bugs"}
      </span>
      <span
        className={`shrink-0 text-right ${entry.state === "accepted" ? "font-medium" : "text-muted-foreground"}`}
      >
        <StateStamp state={entry.state} />
      </span>
    </Link>
  );
}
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
