import type { EvaluationTrial } from "./api";
import { formatScore, gradedScore, summarizeScores } from "./results-scores";

export function MeanScore({
  trials,
  total,
}: {
  trials: readonly EvaluationTrial[];
  total: number;
}) {
  const { mean, graded } = summarizeScores(trials);
  return (
    <div className="mt-0.5 text-xs wrap-anywhere whitespace-normal text-muted-foreground">
      <div>Mean Score: {mean === undefined ? "—" : formatScore(mean)}</div>
      <div>
        {graded}/{total} Graded
      </div>
    </div>
  );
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
