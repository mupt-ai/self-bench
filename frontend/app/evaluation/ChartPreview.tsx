import { paretoFrontier } from "@mupt-ai/dari-pareto";
import { ChartScatter, Maximize2 } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { eligibleTrial } from "../../../src/evaluation/eligible";
import { taskSet } from "../../../src/public/release-rule";
import type { BenchmarkPoint } from "../../shared/evaluation/benchmark";
import { vendorColor } from "../../shared/lib/results-format";
import { buttonStyles } from "../../shared/ui/ui";
import { Dialog, DialogHeader } from "../primitives/Dialog";
import { ChartConfigurations, useChosen } from "./ChartConfigurations";
import { ParetoChart } from "./ParetoChart";
import { type AcceptedTask, useRepoRuns } from "./RepoRuns";
import { chartOptions, chosenOptions, configurationPoint } from "./results-chart";
import { type Configuration, configurationsOf } from "./results-model";
import { hasScalarScore } from "./results-scores";

/**
 * Until the accepted tasks load, or if they can't, the tasks some configuration has a usable
 * result for, with no acceptance times.
 */
function tasksRun(configurations: readonly Configuration[]): AcceptedTask[] {
  const seen = new Map<string, AcceptedTask>();
  for (const configuration of configurations) {
    for (const { trial } of configuration.latest) {
      if (!eligibleTrial(trial)) continue;
      seen.set(`${trial.runId}/${trial.taskId}`, {
        runId: trial.runId,
        taskId: trial.taskId,
        difficulty: "",
      });
    }
  }
  return [...seen.values()];
}

/**
 * The configurations the chart can plot, and the accepted tasks, by key, they are plotted over.
 * Only the Results page shows the chart; elsewhere there are none.
 */
export function useChartOptions() {
  const { url, runs, credentials, accepted, onResults } = useRepoRuns();
  const configurations = useMemo(() => configurationsOf(runs, credentials), [runs, credentials]);
  const tasks = useMemo(
    () => (accepted ?? tasksRun(configurations)).map((task) => `${task.runId}/${task.taskId}`),
    [configurations, accepted],
  );
  const options = useMemo(
    () => (onResults ? chartOptions(configurations, tasks) : []),
    [onResults, configurations, tasks],
  );
  return { url, tasks, options, showScores: runs.some((run) => run.trials.some(hasScalarScore)) };
}

const WIDTH = 132;
const HEIGHT = 44;
const PAD = 4;

/**
 * The chart in miniature: each point in its vendor's color on a log cost axis, and the frontier
 * joining the best ones. No axes or labels; the dialog has those.
 */
function MiniChart({ points }: { points: readonly BenchmarkPoint[] }) {
  if (!points.length)
    return (
      <svg width={WIDTH} height={HEIGHT} viewBox={`0 0 ${WIDTH} ${HEIGHT}`} aria-hidden="true" />
    );
  const costs = points.map((point) => Math.log10(Math.max(point.cost, 1e-4)));
  const accuracies = points.map((point) => point.accuracy);
  const span = (values: number[]) => {
    const [low, high] = [Math.min(...values), Math.max(...values)];
    return high > low ? [low, high] : [low - 1, high + 1];
  };
  const [x0, x1] = span(costs);
  const [y0, y1] = span(accuracies);
  const x = (point: BenchmarkPoint) =>
    PAD +
    ((Math.log10(Math.max(point.cost, 1e-4)) - (x0 ?? 0)) / ((x1 ?? 1) - (x0 ?? 0))) *
      (WIDTH - 2 * PAD);
  const y = (point: BenchmarkPoint) =>
    HEIGHT - PAD - ((point.accuracy - (y0 ?? 0)) / ((y1 ?? 1) - (y0 ?? 0))) * (HEIGHT - 2 * PAD);
  const frontier = paretoFrontier(
    points.map((point) => ({
      ...point,
      id: point.id,
      label: point.name,
      x: point.cost,
      y: point.accuracy,
    })),
    { xObjective: "minimize", yObjective: "maximize" },
  ).sort((a, b) => a.cost - b.cost);
  return (
    <svg width={WIDTH} height={HEIGHT} viewBox={`0 0 ${WIDTH} ${HEIGHT}`} aria-hidden="true">
      <polyline
        points={frontier.map((point) => `${x(point)},${y(point)}`).join(" ")}
        fill="none"
        stroke="currentColor"
        strokeOpacity={0.45}
        strokeDasharray="2 2"
      />
      {points.map((point) => (
        <circle
          key={point.id}
          cx={x(point)}
          cy={y(point)}
          r={2.5}
          fill={vendorColor({ provider: point.provider, model: { name: point.model } })}
        />
      ))}
    </svg>
  );
}

const plural = (count: number, word: string) =>
  `${count.toLocaleString()} ${word}${count === 1 ? "" : "s"}`;

/**
 * The Results chart: a small preview in the repository header that opens the full chart in a
 * dialog, or on a phone a Chart button in the page's actions. The chart plots the configurations
 * chosen in the dialog over the accepted tasks all of them have a usable result on, as a release
 * does with the settings ticked. Hidden until some configuration has a usable result.
 */
export function ChartPreview({
  pages,
  variant = "card",
}: {
  /** Where the runs' pages live: `/repos/<owner>/<name>`, or `/benchmarks`. */
  pages: string;
  /** The header's card, or on a phone, where the card has no room, a plain Chart button. */
  variant?: "card" | "button";
}) {
  const { url, tasks, options, showScores } = useChartOptions();
  const navigate = useNavigate();
  const close = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [cohortMode, setCohortMode] = useState<"fixed" | "intersection">("fixed");
  const [saved, choose] = useChosen(url);
  const chosen = useMemo(() => chosenOptions(options, saved), [options, saved]);
  const shared = useMemo(() => taskSet(chosen, tasks), [chosen, tasks]);
  const cohort = cohortMode === "fixed" ? tasks : shared;
  const points = useMemo(
    () =>
      cohort.length
        ? chosen.flatMap((option) => configurationPoint(option.configuration, cohort) ?? [])
        : [],
    [chosen, cohort],
  );
  if (!options.length) return null;
  const summary = !chosen.length
    ? "Choose configurations to chart."
    : !cohort.length
      ? "They share no accepted task with a usable result. Untick one or switch to Fixed Cohort."
      : cohortMode === "fixed"
        ? `Fixed cohort of ${plural(cohort.length, "accepted task")}.${showScores ? "" : " Partial runs keep their denominator fixed so they never shift other models."}${points.some((point) => point.cost <= 0) ? " Settings with no recorded spend sit at $0.00." : ""}`
        : `Exploratory intersection: ${plural(cohort.length, "accepted task")} all chosen configurations graded.${points.some((point) => point.cost <= 0) ? " Settings with no recorded spend sit at $0.00." : ""}`;
  return (
    <>
      {variant === "button" ? (
        <button
          type="button"
          className={buttonStyles.secondary}
          aria-label="Open Chart"
          onClick={() => setOpen(true)}
        >
          <ChartScatter aria-hidden="true" />
          Chart
        </button>
      ) : (
        <button
          type="button"
          className="group flex items-center gap-3 border border-border bg-card px-2.5 py-2 text-left text-muted-foreground transition-colors hover:border-foreground/25 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          aria-label="Open Chart"
          title="Open Chart"
          onClick={() => setOpen(true)}
        >
          <MiniChart
            points={points
              .filter((point) => point.cost > 0)
              .map((point) =>
                showScores && point.meanScore !== undefined
                  ? { ...point, accuracy: point.meanScore * 100 }
                  : point,
              )}
          />
          {/* Centered against the chart, so the space above and below the text is the same. */}
          <span className="flex shrink-0 flex-col justify-center gap-1 whitespace-nowrap">
            <span className="text-xs leading-4 font-medium text-foreground">Chart</span>
            <span className="flex items-center gap-1.5 text-[11px] leading-4">
              <Maximize2
                className="size-3 shrink-0 opacity-60 group-hover:opacity-100"
                aria-hidden="true"
              />
              {points.length
                ? `${plural(points.length, "point")} · ${plural(cohort.length, "task")}`
                : "No points"}
            </span>
          </span>
        </button>
      )}
      {open && (
        <Dialog
          initialFocus={close}
          onDismiss={() => setOpen(false)}
          size="wide"
          aria-labelledby="results-chart-title"
          // The app's dialogs ignore Escape (closedby="none"); this one closes on it.
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              setOpen(false);
            }
          }}
        >
          <DialogHeader
            title="Chart"
            titleId="results-chart-title"
            description="Scored through the shared cohort engine. Select a point to inspect the exact scored runs."
            onClose={() => setOpen(false)}
            closeRef={close}
          />
          <div className="p-4 sm:p-6">
            <fieldset
              aria-label="Chart Cohort"
              className="mb-3 flex flex-wrap items-center gap-1.5 border-0 p-0"
            >
              {(
                [
                  ["fixed", `Fixed Cohort (${tasks.length})`],
                  ["intersection", `Shared Tasks · Exploratory (${shared.length})`],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={cohortMode === mode}
                  onClick={() => setCohortMode(mode)}
                  className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
                    cohortMode === mode
                      ? "border-foreground bg-foreground text-background"
                      : "border-input bg-card text-muted-foreground hover:border-foreground/40 hover:text-foreground"
                  }`}
                >
                  {label}
                </button>
              ))}
            </fieldset>
            <ChartConfigurations
              options={options}
              tasks={tasks.length}
              chosen={chosen}
              custom={saved !== undefined}
              summary={summary}
              choose={choose}
            />
            {points.length ? (
              <ParetoChart
                points={points}
                showScores={showScores}
                showTitle={false}
                onSelect={(runId, point) => {
                  setOpen(false);
                  if (point.attemptParam) {
                    navigate(`${pages}/results?trial=${encodeURIComponent(point.attemptParam)}`);
                    return;
                  }
                  const runsParam = (point.runIds?.length ? point.runIds : [runId]).join(",");
                  navigate(
                    `${pages}/results?run=${encodeURIComponent(runsParam)}&config=${encodeURIComponent(point.id)}`,
                  );
                }}
              />
            ) : (
              <p className="panel p-4 text-sm text-muted-foreground sm:p-6">{summary}</p>
            )}
          </div>
        </Dialog>
      )}
    </>
  );
}
