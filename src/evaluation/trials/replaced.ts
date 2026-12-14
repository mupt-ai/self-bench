import type { ArtifactStore } from "../../artifacts/index.js";
import type { EvaluationScope } from "../../contracts/evaluation-scope.js";
import { trialOutcome } from "../scoring.js";
import { listEvaluations } from "../store.js";

/** The query flag that confirms a replacement may drop the task's results. */
const DROP_RESULTS = "dropResults";

/**
 * How many scored results (passed or failed) a task has in the scopes' live runs. Replacing the
 * task takes them out of current results, so a replacement asks for `dropResults=true` first.
 */
export async function scoredResults(
  artifacts: ArtifactStore,
  scopes: readonly EvaluationScope[],
  task: { runId: string; taskId: string },
): Promise<number> {
  let count = 0;
  for (const scope of scopes)
    for (const run of await listEvaluations(artifacts, scope))
      for (const trial of run.trials)
        if (trial.runId === task.runId && trial.taskId === task.taskId) {
          const outcome = trialOutcome(trial);
          if (outcome === "passed" || outcome === "failed") count += 1;
        }
  return count;
}

/** Refuses a replacement that would drop scored results unless the request confirmed it. */
export async function dropWarning(
  url: URL,
  count: () => Promise<number>,
): Promise<[409, { error: string; scoredResults: number }] | undefined> {
  if (url.searchParams.get(DROP_RESULTS) === "true") return undefined;
  const results = await count();
  if (!results) return undefined;
  return [
    409,
    {
      error: `This task has ${results} scored result${results === 1 ? "" : "s"}. Replacing it drops them from current results; send ${DROP_RESULTS}=true to replace it anyway.`,
      scoredResults: results,
    },
  ];
}
