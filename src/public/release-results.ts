import { evaluationTaskKey } from "../contracts/evaluation.js";
import { eligibleTrial } from "../evaluation/eligible.js";
import { laterAttempt, type TrialAttempt } from "../evaluation/scoring.js";
import { type Setting, settingOf } from "../evaluation/setting.js";
import type { EvaluationRun } from "../evaluation/types.js";
import type { Harness } from "../gateway/routing.js";
import type { ReleaseSignIn } from "./release-types.js";

export type { Setting } from "../evaluation/setting.js";

/**
 * A setting is model, harness, and reasoning level, with any run condition and subagent model
 * (evaluation/setting.ts). Its eligible result on each task is the latest eligible trial across
 * all credential routes and custom endpoints; `latest` also tracks the latest attempt of any
 * status so fixed-cohort scoring can report attempted, errored, and unpriced trials separately.
 */

/** The credential fields a setting needs. Deleted credentials still resolve old runs. */
export interface CredentialFacts {
  auth: ReleaseSignIn;
  endpoint?: string;
}

/** The managed model credential has no stored entry; it is OpenRouter with an API key. */
const MANAGED_MODEL = "managed-model";

/**
 * The setting a run's trials on `harness` belong to, or undefined when it cannot resolve. Without
 * `credentials`, as on the app's Results page, any recorded credential resolves.
 */
function releaseSettingOf(
  run: EvaluationRun,
  harness: Harness,
  credentials?: ReadonlyMap<string, CredentialFacts>,
): Setting | undefined {
  if (!run.credentials) return undefined;
  const { modelCredentialId: id, subscriptionUserId } = run.credentials;
  // A member's private account is never among the workspace's credentials.
  const known = subscriptionUserId !== undefined || id === MANAGED_MODEL || credentials?.has(id);
  if (credentials && !known) return undefined;
  return settingOf(run, harness);
}

/** A setting with its chosen eligible result per task key, plus latest attempt of any status. */
export interface SettingResults {
  setting: Setting;
  results: Map<string, TrialAttempt>;
  latest: Map<string, TrialAttempt>;
}

/** Every setting's latest eligible result and latest attempt per task, keyed by setting key. */
export function resultsBySetting(
  runs: readonly EvaluationRun[],
  credentials?: ReadonlyMap<string, CredentialFacts>,
): Map<string, SettingResults> {
  const bySetting = new Map<string, SettingResults>();
  for (const run of runs) {
    for (const [index, trial] of run.trials.entries()) {
      const setting = releaseSettingOf(run, trial.harness, credentials);
      if (!setting) continue;
      const entry = bySetting.get(setting.key) ?? {
        setting,
        results: new Map(),
        latest: new Map(),
      };
      bySetting.set(setting.key, entry);
      const taskKey = evaluationTaskKey(trial.runId, trial.taskId);
      const candidate: TrialAttempt = { trial, run, index };
      const currentLatest = entry.latest.get(taskKey);
      if (!currentLatest || laterAttempt(candidate, currentLatest))
        entry.latest.set(taskKey, candidate);
      if (!eligibleTrial(trial)) continue;
      const current = entry.results.get(taskKey);
      if (!current || laterAttempt(candidate, current)) entry.results.set(taskKey, candidate);
    }
  }
  return bySetting;
}
