import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { TrialScoreBreakdown } from "./ResultScores";
import { ResultsTable } from "./ResultsTable";
import { configurationPoint } from "./results-chart";
import { credentials, NOW } from "./results-fixture";
import { configurationsOf } from "./results-model";
import { scoreRuns, scoreTasks } from "./results-score-fixture";
import { scoreTick } from "./results-scores";
import { outcomeGridTasks, TaskOutcomeGrid } from "./TaskOutcomeGrid";

test("mean score axis leaves chart headroom unlabeled", () => {
  expect([0, 25, 100, 102.5].map(scoreTick)).toEqual(["0", "0.25", "1", ""]);
});

test("Results report mean score and coverage separately from pass rate, using canonical attempts", () => {
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <ResultsTable
        runs={scoreRuns}
        credentials={credentials}
        accepted={scoreTasks}
        baseUrl="/api/evaluations/golf-scores"
        pages="/benchmarks/golf"
      />
    </MemoryRouter>,
  );
  expect(html).toContain(">0.4167<");
  expect(html).toContain("3/6 Graded");
  expect(html).toContain("Pass Rate: 33%");
  expect(html).not.toContain(">33%<");
});

test("a scalar task grid box exposes its counted grade on hover, not an old pass or a failed retry", () => {
  const configurations = configurationsOf(scoreRuns, credentials, NOW);
  const html = renderToStaticMarkup(
    <TaskOutcomeGrid
      configurations={configurations}
      tasks={outcomeGridTasks(configurations)}
      showScores
      onOpenTask={() => {}}
      onOpenAudit={() => {}}
    />,
  );
  expect(html).toMatch(/aria-label="GPT-6 on swing-333: [^"]*Score 0\.25"/);
  expect(html).toMatch(/aria-label="GPT-6 on swing-zero: [^"]*Score 0"/);
  expect(html).toMatch(/aria-label="GPT-6 on swing-full: [^"]*Score 1"/);
  expect(html).toMatch(/title="GPT-6 on swing-333:[^"]*Score 0\.25"[^>]*><\/button>/);
  expect(html).not.toMatch(/aria-label="GPT-6 on swing-(?:error|ungraded): [^"]*Score /);
});

test("trial details show rubric scores and weights even for a zero criterion", () => {
  const trial = scoreRuns[1]?.trials[0];
  if (!trial) throw new Error("Missing rubric fixture");
  const html = renderToStaticMarkup(<TrialScoreBreakdown trial={trial} />);
  expect(html).toContain("Score: 0.25");
  expect(html).toContain("Pass Threshold: 1");
  expect(html).toContain('Swing Direction</dt><dd class="tabular-nums">0 ');
  expect(html).toContain("Weight 3");
});

test("chart score includes a valid zero and leaves non-graded tasks out of the mean", () => {
  const [configuration] = configurationsOf(scoreRuns, credentials, NOW);
  if (!configuration) throw new Error("Missing configuration");
  const point = configurationPoint(
    configuration,
    scoreTasks.map(({ runId, taskId }) => `${runId}/${taskId}`),
  );
  expect(point).toMatchObject({ graded: 3, tasks: 6, errors: 1, runIds: ["golf-rescore"] });
  expect(point?.meanScore).toBeCloseTo(1.25 / 3);
  expect(point?.accuracy).toBeCloseTo(100 / 6);
});
