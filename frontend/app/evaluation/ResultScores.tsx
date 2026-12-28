import type { EvaluationTrial } from "../../shared/api/evaluation";
import { NoValue } from "./ResultsMarks";
import type { Tally } from "./results-model";
import { formatScore, gradedScore } from "./results-scores";

export function ResultMetric({
  totals,
  total,
  showScores,
}: {
  totals: Tally;
  total: number;
  showScores: boolean;
}) {
  const {
    passRate,
    score: { mean, graded },
  } = totals;
  const rate = passRate === undefined ? undefined : `${passRate.toFixed(0)}%`;
  if (!showScores) return rate ?? <NoValue width={3} />;
  const value = mean === undefined ? "—" : formatScore(mean);
  const detail = `Mean Score: ${value} · ${graded}/${total} Graded · Pass Rate: ${rate ?? "—"}`;
  return <span title={detail}>{value}</span>;
}

export function TrialScoreBreakdown({ trial }: { trial: EvaluationTrial }) {
  const score = gradedScore(trial);
  if (score === undefined) return null;
  const rubric = trial.rubric;
  return (
    <section aria-label="Trial Score" className="border-b border-border px-4 py-3 text-xs sm:px-6">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 tabular-nums">
        <h3 className="font-medium">Score: {formatScore(score)}</h3>
        {rubric && (
          <span className="text-muted-foreground">
            Pass Threshold: {formatScore(rubric.passThreshold)}
          </span>
        )}
      </div>
      {rubric && rubric.criteria.length > 0 && (
        <dl aria-label="Criterion Scores" className="mt-2 divide-y divide-border">
          {rubric.criteria.map((criterion) => (
            <div
              key={criterion.id}
              className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 py-1.5"
            >
              <dt className="break-words">{criterion.id}</dt>
              <dd className="tabular-nums">
                {formatScore(criterion.score)}{" "}
                <span className="text-muted-foreground">
                  · Weight {formatScore(criterion.weight)}
                </span>
              </dd>
              {criterion.detail && (
                <dd className="col-span-2 whitespace-pre-wrap text-muted-foreground">
                  {criterion.detail}
                </dd>
              )}
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}
