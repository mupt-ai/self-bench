import { trialPassed, trialScore } from "../contracts/scoring.js";
import type { TrialAttempt } from "../evaluation/scoring.js";
import { trialMinutes } from "../evaluation/trials/attempt-minutes.js";
import { canonicalJson, sha256 } from "../lib/hash.js";
import type { CredentialFacts } from "./release-results.js";
import { approvedKeys, type Candidate, type ReleaseTask } from "./release-rule.js";

function summarizeAttempts(
  entries: ReadonlyMap<string, TrialAttempt>,
  approved: ReadonlySet<string>,
) {
  return [...entries.entries()]
    .filter(([task]) => approved.has(task))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([task, { run, index, trial }]) => [
      task,
      run.id,
      index,
      trial.status,
      trialScore(trial),
      trialPassed(trial),
      trial.apiCostUsd,
    ]);
}

/** Changes whenever anything the release would contain, or the line's head, changes. */
export function fingerprintOf(
  inputs: {
    tasks: readonly ReleaseTask[];
    headId?: string;
    currentId?: string;
    published?: { tasks: readonly string[] };
    publishedLost?: boolean;
  },
  all: readonly Candidate[],
): string {
  // The published tasks are offered too, approved still or not.
  const offered = new Set([...approvedKeys(inputs.tasks), ...(inputs.published?.tasks ?? [])]);
  return sha256(
    canonicalJson({
      head: inputs.headId ?? null,
      current: inputs.currentId ?? null,
      lost: inputs.publishedLost === true,
      tasks: [...inputs.tasks].sort((left, right) => left.key.localeCompare(right.key)),
      settings: all.map((entry) => [
        entry.setting.key,
        summarizeAttempts(entry.results, offered),
        summarizeAttempts(entry.latest, offered),
      ]),
    }),
  );
}

/** Private per-setting, per-task trial map stored on `detail.results` (only graded tasks). */
export function resultsOf(chosen: readonly Candidate[], tasks: readonly string[]) {
  return Object.fromEntries(
    chosen.map((entry) => [
      entry.setting.key,
      Object.fromEntries(
        tasks.flatMap((task) => {
          const result = entry.results.get(task);
          if (!result) return [];
          const { trial } = result;
          const minutes = trialMinutes(trial);
          return [
            [
              task,
              {
                pass: trialPassed(trial),
                costUsd: trial.apiCostUsd,
                costSource: trial.costSource,
                tokens: trial.tokenUsage,
                cacheWritesInferred: trial.cacheWritesInferred,
                startedAt: trial.startedAt,
                finishedAt: trial.finishedAt,
                ...(minutes !== undefined ? { minutes } : {}),
                // Tells the grading this result came from apart from a later re-grade.
                gradedAt: trial.gradedAt ?? null,
                evaluationId: result.run.id,
                trialIndex: result.index,
                batchId: result.run.batchId,
              },
            ],
          ];
        }),
      ),
    ]),
  );
}

/** Private per-setting detail: routes, pricing, token sums, and trial dates. */
export function detailOf(
  entry: Candidate,
  tasks: readonly string[],
  credentials: ReadonlyMap<string, CredentialFacts>,
) {
  const chosen = tasks.flatMap((task) => {
    const result = entry.results.get(task);
    return result ? [result] : [];
  });
  const sum = (field: "input" | "output" | "cacheRead" | "cacheWrite") =>
    chosen.reduce((total, result) => total + (result.trial.tokenUsage?.[field] ?? 0), 0);
  const times = chosen.flatMap((result) =>
    result.trial.finishedAt ? [result.trial.finishedAt] : [],
  );
  times.sort();
  const latestRun = chosen
    .map((result) => result.run)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .at(-1);
  return {
    routes: chosen.map(({ run }) => ({
      evaluationId: run.id,
      provider: run.credentials?.provider,
      signIn: credentials.get(run.credentials?.modelCredentialId ?? "")?.auth,
      endpoint: credentials.get(run.credentials?.modelCredentialId ?? "")?.endpoint,
    })),
    sandbox: latestRun?.sandbox,
    pricing: latestRun?.pricing,
    tokens: {
      input: sum("input"),
      output: sum("output"),
      cacheRead: sum("cacheRead"),
      cacheWrite: sum("cacheWrite"),
    },
    firstTrialAt: times[0],
    lastTrialAt: times.at(-1),
  };
}
