import type { ReviewCandidate } from "../../../../src/code-review/store";
import { Button, buttonStyles } from "../primitives/ui";

const STATES = { accepted: "Approved", rejected: "Excluded", needs_review: "Needs Review" };
const SOURCES = { mixed: "Both Sources", incident: "Bug Fix", comment: "Review Comment" };
const CONFIDENCE = { high: "High Confidence", medium: "Medium Confidence" };

/** What a case is called wherever one is listed or picked. */
export const caseLabel = (entry: ReviewCandidate) =>
  `PR #${entry.pullNumber} · ${entry.bugs[0]?.path ?? SOURCES[entry.source]}`;

/** One case: its proposed bugs and their evidence, with the decision that lets it run. */
export function CaseRow({
  entry,
  base,
  busy,
  onDecide,
}: {
  entry: ReviewCandidate;
  base: string;
  busy: boolean;
  onDecide(decision: "approve" | "reject"): void;
}) {
  return (
    <details className="group text-sm">
      <summary className="flex cursor-pointer flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 hover:bg-accent">
        <span className="shrink-0 font-medium">PR #{entry.pullNumber}</span>
        <span className="min-w-0 flex-1 basis-48 truncate font-mono text-[13px] text-muted-foreground">
          {entry.bugs[0]?.path}
        </span>
        <span className="shrink-0 text-muted-foreground">
          {SOURCES[entry.source]} · {entry.bugs.length} {entry.bugs.length === 1 ? "Bug" : "Bugs"}
        </span>
        <span
          className={`w-24 shrink-0 text-right ${entry.state === "accepted" ? "font-medium" : "text-muted-foreground"}`}
        >
          {STATES[entry.state]}
        </span>
      </summary>
      <div className="space-y-4 border-t border-border px-4 py-4">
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
        <div className="flex flex-wrap items-center gap-2">
          {entry.state !== "accepted" && (
            <Button size="small" disabled={busy} onClick={() => onDecide("approve")}>
              Approve Case
            </Button>
          )}
          {entry.state !== "rejected" && (
            <Button size="small" disabled={busy} onClick={() => onDecide("reject")}>
              Exclude Case
            </Button>
          )}
          {entry.state === "accepted" && (
            <a className={buttonStyles.secondary} href={`${base}/${entry.id}.tar.gz`}>
              Download Harbor Dataset
            </a>
          )}
        </div>
      </div>
    </details>
  );
}
