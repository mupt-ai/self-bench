import { aggregateValidationBench } from "../../../../src/code-review/scoring";
import type {
  ReviewCandidate,
  ValidationBenchRun,
} from "../../../../src/code-review/store";
import { cn } from "../primitives/cn";
import { InfoTooltip } from "../primitives/tooltip";
import { caseLabel } from "./CaseRow";

const metrics = [
  {
    key: "f1",
    label: "F1",
    help: "A balance of recall and precision. A low score in either pulls F1 down.",
  },
  {
    key: "recall",
    label: "Recall",
    help: "The share of known critical or severe bugs (P0 and P1) the reviewer found.",
  },
  {
    key: "precision",
    label: "Precision",
    help: "The share of all comments that match a known bug or describe a new bug confirmed by both judges.",
  },
] as const;
const percent = (ratio: number | null) =>
  ratio === null ? "—" : `${(ratio * 100).toFixed(1)}%`;
const usd = (cost: number | null) =>
  cost === null ? "Unknown" : `$${cost.toFixed(4)}`;
const severity = { P0: "Critical", P1: "Severe", P2: "Minor" };
const verdict = {
  known: "Known Bug",
  novel: "New Bug Confirmed",
  uncredited: "Not Credited",
};
const failures = {
  review: "Review Failed",
  grading: "Grading Failed",
  invalid_response: "Invalid Response",
};

type Aggregate = ReturnType<typeof aggregateValidationBench>;
function Scores({
  counts,
  compact = false,
}: {
  counts: Pick<
    Aggregate,
    | "f1"
    | "recall"
    | "precision"
    | "seriousFound"
    | "seriousTotal"
    | "creditedComments"
    | "totalComments"
  >;
  compact?: boolean;
}) {
  return (
    <dl
      className={cn(
        "grid grid-cols-3 divide-x divide-border border-y border-border",
        compact && "bg-card",
      )}
    >
      {metrics.map(({ key, label, help }) => (
        <div className="min-w-0 space-y-1 px-2 py-3 sm:px-4" key={key}>
          <dt className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            {label}
            {!compact && <InfoTooltip label={help} />}
          </dt>
          <dd
            className={cn(
              "font-medium tabular-nums",
              !compact && "text-xl sm:text-2xl",
            )}
          >
            {percent(counts[key])}
          </dd>
          {key === "recall" && (
            <dd className="text-xs text-muted-foreground">
              {counts.seriousFound} of {counts.seriousTotal} serious bugs
            </dd>
          )}
          {key === "precision" && (
            <dd className="text-xs text-muted-foreground">
              {counts.creditedComments} of {counts.totalComments} comments
            </dd>
          )}
        </div>
      ))}
    </dl>
  );
}

function Attempt({
  run,
  task,
}: {
  run: ValidationBenchRun;
  task?: ReviewCandidate;
}) {
  const score = run.score;
  // Older V1 attempts predate the per-run budget and do not have these fields.
  const { budgetUsd, totalCostUsd } = run as ValidationBenchRun & {
    budgetUsd?: number | null;
    totalCostUsd?: number | null;
  };
  const matched = new Set(score?.decisions.flatMap(({ bugIds }) => bugIds));
  const known = task?.bugs ?? [];
  return (
    <details className="border-t border-border text-sm">
      <summary className="cursor-pointer px-4 py-3 wrap-anywhere">
        {task ? caseLabel(task) : "Task Details Unavailable"}
        <span className="block text-xs text-muted-foreground">
          {new Date(run.createdAt).toLocaleString()} ·{" "}
          {run.score
            ? `F1 ${percent(run.score.f1)} · ${run.score.totalComments} ${run.score.totalComments === 1 ? "Comment" : "Comments"}`
            : failures[run.failure]}
        </span>
      </summary>
      <div className="space-y-4 px-4 pb-4">
        {score && <Scores counts={score} compact />}
        <dl className="flex flex-wrap gap-x-6 gap-y-2 text-xs text-muted-foreground tabular-nums">
          <div className="flex items-center gap-1">
            <dt>Soft Run Budget:</dt>
            <dd>{budgetUsd == null ? "Not Available" : usd(budgetUsd)}</dd>
            <InfoTooltip label="SelfBench checks the budget before each request. One request already in progress may take the total over budget. Older attempts did not record a run budget." />
          </div>
          <div className="flex items-center gap-1">
            <dt>Total Run Cost:</dt>
            <dd>{usd(totalCostUsd ?? null)}</dd>
            <InfoTooltip label="This covers the reviewer and judges. The total is unknown if usage could not be measured, a failed request may have been billed, or an older attempt did not record the total." />
          </div>
          <div className="flex gap-1">
            <dt>Review Cost:</dt>
            <dd>{usd(run.score ? run.score.costUsd : run.reviewCostUsd)}</dd>
          </div>
          <div className="flex gap-1">
            <dt>Judge Cost:</dt>
            <dd>{usd(run.gradingCostUsd)}</dd>
          </div>
          <div className="flex gap-1">
            <dt>Review Time:</dt>
            <dd>
              {(
                (run.score ? run.score.latencyMs : run.latencyMs) / 1000
              ).toFixed(1)}
              s
            </dd>
          </div>
        </dl>
        {!score ? (
          <p className="text-muted-foreground">
            This attempt has no score and is not included in F1, recall, or
            precision.
          </p>
        ) : (
          <>
            {known.length > 0 && (
              <section className="space-y-2">
                <h3 className="font-medium">Known Bugs</h3>
                <ul className="divide-y divide-border border border-border">
                  {known.map((bug) => (
                    <li className="px-3 py-2 wrap-anywhere" key={bug.id}>
                      <span className="font-medium">
                        {matched.has(bug.id) ? "Found" : "Missed"}
                        {bug.severity ? ` · ${severity[bug.severity]}` : ""}
                      </span>
                      <span className="ml-2 font-mono text-xs text-muted-foreground">
                        {bug.path}:{bug.line}
                      </span>
                      <p>{bug.impact}</p>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            <section className="space-y-2">
              <h3 className="font-medium">Reviewer Comments</h3>
              {score.totalComments === 0 && (
                <p className="text-muted-foreground">
                  The reviewer left no comments. Precision and F1 are not
                  defined for this attempt.
                </p>
              )}
              {score.decisions.map((decision) => {
                const finding = score.findings[decision.finding];
                return (
                  <article
                    className="space-y-2 border border-border p-3 wrap-anywhere"
                    key={decision.finding}
                  >
                    <h4 className="font-medium">
                      {verdict[decision.verdict]}
                      {finding && (
                        <span className="ml-2 font-mono text-xs text-muted-foreground">
                          {finding.path}:{finding.line}
                        </span>
                      )}
                    </h4>
                    {finding && (
                      <p>
                        {finding.mechanism} {finding.impact}
                      </p>
                    )}
                    {finding && <p>{finding.evidence}</p>}
                    <p className="text-muted-foreground">{decision.reason}</p>
                    {decision.novelJudges?.map((judge, index) => (
                      <details
                        key={run.novelJudges[index]}
                        className="border-t border-border pt-2"
                      >
                        <summary className="cursor-pointer text-muted-foreground">
                          {run.novelJudges[index]} ·{" "}
                          {judge.verdict === "confirmed"
                            ? `Confirmed${judge.severity ? ` (${severity[judge.severity]})` : ""}`
                            : "Not Confirmed"}
                        </summary>
                        <p className="mt-2">{judge.reason}</p>
                        {judge.evidence && (
                          <pre className="mt-2 whitespace-pre-wrap bg-muted p-2 text-xs wrap-anywhere">
                            {judge.evidence.path}: {judge.evidence.quote}
                          </pre>
                        )}
                      </details>
                    ))}
                  </article>
                );
              })}
            </section>
          </>
        )}
      </div>
    </details>
  );
}

export function ReviewResults({
  runs,
  cases,
}: {
  runs: ValidationBenchRun[];
  cases: ReviewCandidate[];
}) {
  const groups = new Map<string, ValidationBenchRun[]>();
  for (const run of runs) {
    const key = JSON.stringify([run.reviewer, ...run.novelJudges]);
    const group = groups.get(key);
    if (group) group.push(run);
    else groups.set(key, [run]);
  }
  const tasks = new Map(cases.map((entry) => [entry.id, entry]));
  return (
    <section className="space-y-4" aria-label="Review Scores">
      <div className="flex items-center gap-1.5">
        <h2 className="font-medium">Scores by Reviewer</h2>
        <InfoTooltip label="Each score combines the counts from successful attempts using the same reviewer and judges. Compare reviewers on the same set of tasks. Failed or invalid attempts are shown separately, and a dash means there is no score." />
      </div>
      {Array.from(groups, ([key, attempts]) => {
        const first = attempts[0];
        const counts = aggregateValidationBench(attempts);
        return (
          <article className="panel min-w-0" key={key}>
            <div className="px-4 py-3">
              <h3 className="font-medium wrap-anywhere">{first.reviewer}</h3>
              <p className="mt-1 text-xs text-muted-foreground wrap-anywhere">
                Judges: {first.novelJudges.join(" and ")}
              </p>
            </div>
            <Scores counts={counts} />
            <p className="px-4 py-3 text-sm text-muted-foreground">
              {counts.scored} of {counts.attempts} scored ·{" "}
              {counts.reviewFailures} review failures · {counts.gradingFailures}{" "}
              grading failures · {counts.invalidResponses} invalid responses
            </p>
            {attempts.map((run) => (
              <Attempt key={run.id} run={run} task={tasks.get(run.caseId)} />
            ))}
          </article>
        );
      })}
    </section>
  );
}
