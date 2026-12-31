import { evaluationTaskKey } from "../contracts/evaluation.js";
import { trialPassed, trialScore } from "../contracts/scoring.js";
import type { Harness } from "../gateway/routing.js";
import type { SettingResults } from "../public/release-results.js";
import { costTotal } from "./cost/total.js";
import type { SummaryTask } from "./summaries/model-summary.js";
import { configurationName } from "./summaries/model-summary-material.js";

/** One configuration's score on the tasks results count on. */
interface ConfigurationResult {
  /** The setting key that model summaries and releases name it by. */
  key: string;
  name: string;
  model: string;
  harness: Harness;
  reasoning: string;
  /** Tasks it has a scored result on, and how many of those passed. */
  scored: number;
  passed: number;
  /** How many of its scored tasks a provider's cyber classifier blocked (scored as failures). */
  blocked: number;
  /** Percent of its scored tasks it passed. */
  passRate: number;
  /** Mean normalized score (0-100) across scored tasks when any task uses scalar/rubric grading. */
  meanScore?: number;
  costPerTaskUsd?: number;
}

/** One configuration's latest scored result on one task. */
interface TrialResult {
  configuration: string;
  passed: boolean;
  /** Normalized scalar score in [0, 1] when non-binary or rubric-scored. */
  score?: number;
  /** A provider's cyber classifier blocked it, so it failed without running its tests. */
  blocked?: true;
  /** The evaluation and harness that ran it, which explaining its failure names. */
  evaluationId: string;
  trialIndex: number;
  harness: Harness;
  costUsd?: number;
  /** Why it failed its tests, once explained. */
  failureSummary?: string;
}

export interface TaskResults {
  runId: string;
  taskId: string;
  difficulty?: string;
  scored: number;
  passed: number;
  results: TrialResult[];
}

/** What the Results page shows, as data: each configuration's score and each task's results. */
export interface ResultsReport {
  /** Tasks results count on: a repository's accepted tasks, or a benchmark's. */
  tasks: number;
  configurations: ConfigurationResult[];
  taskResults: TaskResults[];
}

/** Configurations in Results order, without constructing the per-task result matrix. */
export function rankedConfigurations(
  settings: ReadonlyMap<string, SettingResults>,
): ConfigurationResult[] {
  return Array.from(settings.values(), ({ setting, results }) => {
    const trials = [...results.values()].map((result) => result.trial);
    const passed = trials.filter((trial) => trialPassed(trial)).length;
    const scores = trials.map((trial) => trialScore(trial) ?? 0);
    const hasScalar = trials.some(
      (trial) => trial.rubric !== undefined || (trialScore(trial) !== 0 && trialScore(trial) !== 1),
    );
    const { perTask } = costTotal(trials);
    return {
      key: setting.key,
      name: configurationName(setting),
      model: setting.modelName,
      harness: setting.harness,
      reasoning: setting.reasoningLevel,
      scored: trials.length,
      passed,
      blocked: trials.filter((trial) => trial.cyberBlocked).length,
      passRate: trials.length ? (passed / trials.length) * 100 : 0,
      ...(hasScalar && trials.length
        ? { meanScore: (scores.reduce((sum, value) => sum + value, 0) / trials.length) * 100 }
        : {}),
      ...(perTask !== undefined ? { costPerTaskUsd: perTask } : {}),
    };
  }).sort((a, b) => b.passRate - a.passRate || a.name.localeCompare(b.name));
}

/**
 * The report for settings already narrowed to the counted tasks (`summarizable`), which take each
 * task's latest scored result, as the chart, model summaries and releases do. Configurations sort
 * by pass rate, best first; tasks by how many configurations passed them, fewest first.
 */
export function resultsReport(
  settings: ReadonlyMap<string, SettingResults>,
  tasks: readonly Pick<SummaryTask, "runId" | "taskId" | "difficulty">[],
): ResultsReport {
  const byTask = new Map<string, TrialResult[]>();
  for (const { setting, results } of settings.values()) {
    for (const [task, { trial, run, index }] of results) {
      const list = byTask.get(task) ?? [];
      byTask.set(task, list);
      const score = trialScore(trial);
      list.push({
        configuration: setting.key,
        passed: trialPassed(trial),
        ...(score !== undefined && (trial.rubric !== undefined || (score !== 0 && score !== 1))
          ? { score }
          : {}),
        ...(trial.cyberBlocked ? { blocked: true as const } : {}),
        evaluationId: run.id,
        trialIndex: index,
        harness: trial.harness,
        ...(trial.apiCostUsd !== undefined ? { costUsd: trial.apiCostUsd } : {}),
        ...(trial.failureSummary ? { failureSummary: trial.failureSummary.text } : {}),
      });
    }
  }
  const taskResults = tasks.map(({ runId, taskId, difficulty }) => {
    const results = byTask.get(evaluationTaskKey(runId, taskId)) ?? [];
    return {
      runId,
      taskId,
      ...(difficulty ? { difficulty } : {}),
      scored: results.length,
      passed: results.filter((result) => result.passed).length,
      results,
    };
  });
  const passShare = (task: TaskResults) => (task.scored ? task.passed / task.scored : 1);
  return {
    tasks: tasks.length,
    configurations: rankedConfigurations(settings),
    taskResults: taskResults.sort(
      (a, b) => passShare(a) - passShare(b) || a.taskId.localeCompare(b.taskId),
    ),
  };
}
