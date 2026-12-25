import { evaluationTaskKey } from "../contracts/evaluation.js";
import type { AnyLine } from "../db/releases.js";
import { transcriptSteps } from "../evaluation/trials/transcript.js";
import type { EvaluationRun, EvaluationTrial, SolverStep } from "../evaluation/types.js";
import { redactSecrets } from "../lib/redact.js";
import type { PublishedTrial } from "./release-types.js";

/** One setting's result on one task, as a release's `detail.results` records it (release-build.ts). */
export interface ReleasedResult {
  pass?: boolean;
  evaluationId?: string;
  trialIndex?: number;
  /** Wall-clock minutes the attempt took, when it was timed (recorded at release). */
  minutes?: number;
  /** When the counted result was graded; absent on a release from before this was recorded. */
  gradedAt?: string | null;
  /** In its place, on one of those: when the release that counted it was written. */
  countedAt?: string;
  /** The artifact holding the grading as published, which no re-grade rewrites. */
  graded?: string;
}

/** The agent's limit: what stopped the trial's own, else its run's from when a run had one. */
function agentLimit(run: EvaluationRun, trial: EvaluationTrial): { agentMinutes?: number } {
  const agentMinutes = trial.agentMinutes ?? run.agentMinutes;
  return agentMinutes === undefined ? {} : { agentMinutes };
}

/** The parts of a trial a re-grade rewrites. */
export type GradedTrial = Pick<
  PublishedTrial,
  "rewards" | "agentTimedOut" | "verifierTimedOut" | "failureSummary" | "verifierOutput"
>;

/**
 * A counted trial's grading, redacted. Empty when it was re-graded since it was counted, and so
 * no longer says how the published result was reached.
 */
export function gradedTrial(
  trial: EvaluationTrial,
  counted: Pick<ReleasedResult, "gradedAt" | "countedAt">,
  hosts: readonly string[],
): GradedTrial {
  const { gradedAt, countedAt } = counted;
  const regraded =
    gradedAt !== undefined
      ? (trial.gradedAt ?? null) !== gradedAt
      : !!countedAt && !!trial.gradedAt && trial.gradedAt > countedAt;
  if (regraded) return { rewards: {} };
  const output = verifierOutput(trial.log, hosts);
  return {
    // The verifier's checks (task/verifier.ts): the reward and each condition it requires.
    rewards: trial.rewards,
    ...(trial.agentTimedOut ? { agentTimedOut: true } : {}),
    ...(trial.verifierTimedOut ? { verifierTimedOut: true } : {}),
    ...(output ? { verifierOutput: output } : {}),
    ...(trial.failureSummary
      ? {
          failureSummary: {
            ...trial.failureSummary,
            text: redacted(trial.failureSummary.text, hosts),
          },
        }
      : {}),
  };
}

/**
 * Where a release's trials are: its line, and for a group's release the members it recorded
 * (their GitHub ids), whose own runs it counted, however the group has changed since.
 */
export type TrialLine = AnyLine & { members?: readonly number[] };

/** A release's results by setting key, then task key, with the line whose runs hold them. */
export interface ReleasedResults {
  line: TrialLine;
  results: Record<string, Record<string, ReleasedResult>>;
  /** The hosts of the custom endpoints its settings used, which stay private. */
  endpointHosts: string[];
  releasedAt?: string;
}

/** The hosts of a release's custom endpoints, from its `detail.settingsDetail` routes. */
export function endpointHostsOf(settingsDetail: unknown): string[] {
  const hosts = new Set<string>();
  const details =
    settingsDetail && typeof settingsDetail === "object" ? Object.values(settingsDetail) : [];
  for (const detail of details) {
    const routes = (detail as { routes?: unknown })?.routes;
    for (const route of Array.isArray(routes) ? routes : []) {
      const endpoint = (route as { endpoint?: unknown })?.endpoint;
      if (typeof endpoint !== "string" || !endpoint) continue;
      try {
        hosts.add(new URL(endpoint).host);
      } catch {
        hosts.add(endpoint);
      }
    }
  }
  return [...hosts];
}

/** Where a release's trials are read from: their runs, and the files each run kept. */
export interface TrialSource {
  run(line: TrialLine, evaluationId: string): Promise<EvaluationRun | undefined>;
  /** One of a run's artifacts by its name in `trial.artifacts`, as text. */
  artifact(line: TrialLine, evaluationId: string, name: string): Promise<string | undefined>;
  /** A published grading (`ReleasedResult.graded`). */
  grading(key: string): Promise<GradedTrial | undefined>;
}

/**
 * A trial's steps read again from the transcript it kept, when that gives more than its record.
 * Trials recorded before the whole transcript was read kept only its last 100k characters of
 * steps; the kept transcript usually has them all (Pi's last event repeats the conversation).
 */
export async function fullerSteps(
  trial: Pick<EvaluationTrial, "steps" | "artifacts">,
  read: (name: string) => Promise<string | undefined>,
): Promise<SolverStep[]> {
  const names = trial.artifacts.filter((name) => /\/agent\/(pi\.txt|trajectory\.json)$/.test(name));
  const files = new Map<string, string>();
  for (const name of names) {
    const text = await read(name);
    if (text !== undefined) files.set(name, text);
  }
  const steps = transcriptSteps(files);
  return steps && steps.length > trial.steps.length ? steps : trial.steps;
}

/** A setting key's parts: model, harness, reasoning level, and subagent model, as `settingOf` writes them. */
function partsOf(settingKey: string): string[] | undefined {
  try {
    const parts: unknown = JSON.parse(settingKey);
    return Array.isArray(parts) && parts.every((part) => typeof part === "string")
      ? parts
      : undefined;
  } catch {
    return undefined;
  }
}

/** The generation run a task key names. */
const partsOfTask = (taskKey: string): string => partsOf(taskKey)?.[0] ?? "";

/** The public id of the setting a key names, joined as `settingOf` (evaluation/setting.ts) joins it. */
export const settingIdOf = (settingKey: string): string | undefined =>
  partsOf(settingKey)?.join("|");

/** A base URL or endpoint an agent printed from its environment or a config file. */
const ENDPOINT_SETTING =
  /\b([A-Z][A-Z0-9_]*(?:BASE_URL|API_BASE|API_URL|ENDPOINT))\s*([:=])\s*\S+/g;

/**
 * Redacted again on the way out: the runner already replaced the run's own secrets, and this
 * catches any other credential an agent printed (an `env` dump, a config file it read), the
 * endpoint settings beside them, and the release's own endpoint hosts wherever they appear.
 */
function redacted(text: string, hosts: readonly string[]): string {
  let result = redactSecrets(text).replace(ENDPOINT_SETTING, "$1$2[REDACTED]");
  for (const host of hosts) result = result.split(host).join("[REDACTED HOST]");
  return result;
}

const redactedStep = (step: SolverStep, hosts: readonly string[]): SolverStep => ({
  ...step,
  text: redacted(step.text, hosts),
  tools: step.tools.map((tool) => ({
    ...tool,
    input: redacted(tool.input, hosts),
    output: redacted(tool.output, hosts),
  })),
});

/** A section heading of the trial log: Harbor's output, or the path of a file it kept. */
const SECTION = /^--- (Harbor output|\S+) ---$/m;

/**
 * The verifier's test output, from its section of the trial log (output.ts `trialLog`, which
 * already bounds it); undefined when the trial kept none.
 */
function verifierOutput(log: string, hosts: readonly string[]): string | undefined {
  const parts = log.split(SECTION);
  for (let index = 1; index < parts.length; index += 2) {
    if (!parts[index]?.endsWith("/verifier/test-stdout.txt")) continue;
    const text = parts[index + 1]?.trim();
    return text ? redacted(text, hosts) : undefined;
  }
  return undefined;
}

/**
 * The trial a release chose for one setting on one task, as selfbench.dev shows it: undefined
 * when its run no longer holds that trial at the recorded place.
 */
export function publishedTrial(
  run: EvaluationRun,
  chosen: {
    settingKey: string;
    settingId: string;
    taskKey: string;
    taskId: string;
    result: ReleasedResult;
    endpointHosts?: readonly string[];
    /** When the release was written: a later re-grade is not the grading it published. */
    releasedAt?: string;
  },
  /** The trial's steps, when read again from its transcript (`fullerSteps`). */
  steps?: readonly SolverStep[],
  /** Its grading as published, when the release stored it. */
  graded?: GradedTrial,
): PublishedTrial | undefined {
  const { result } = chosen;
  const trial = result.trialIndex === undefined ? undefined : run.trials[result.trialIndex];
  if (
    !trial ||
    trial.harness !== partsOf(chosen.settingKey)?.[1] ||
    // A re-grade against the task's current version moves the trial to that version's run.
    (evaluationTaskKey(trial.runId, trial.taskId) !== chosen.taskKey &&
      !(
        trial.gradedAt &&
        evaluationTaskKey(partsOfTask(chosen.taskKey), trial.taskId) === chosen.taskKey
      ))
  )
    return undefined;
  const hosts = chosen.endpointHosts ?? [];
  return {
    taskId: chosen.taskId,
    settingId: chosen.settingId,
    // What the release counted, not the trial's reward read again.
    passed: result.pass === true,
    ...(graded ??
      gradedTrial(
        trial,
        { ...(chosen.releasedAt ? { countedAt: chosen.releasedAt } : {}), ...result },
        hosts,
      )),
    ...(trial.startedAt ? { startedAt: trial.startedAt } : {}),
    ...(trial.finishedAt ? { finishedAt: trial.finishedAt } : {}),
    ...(trial.agentStartedAt ? { agentStartedAt: trial.agentStartedAt } : {}),
    ...(trial.agentFinishedAt ? { agentFinishedAt: trial.agentFinishedAt } : {}),
    ...agentLimit(run, trial),
    ...(trial.apiCostUsd !== undefined ? { apiCostUsd: trial.apiCostUsd } : {}),
    ...(trial.costSource ? { costSource: trial.costSource } : {}),
    ...(trial.tokenUsage ? { tokenUsage: trial.tokenUsage } : {}),
    ...(trial.cacheWritesInferred ? { cacheWritesInferred: true } : {}),
    steps: (steps ?? trial.steps).map((step) => redactedStep(step, hosts)),
  };
}
