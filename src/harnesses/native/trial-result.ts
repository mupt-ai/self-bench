import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { NativeTrialOutcome } from "./regrade-prepare.js";

/** Keep the trial and its enclosing Harbor job in sync. */
export async function saveTrialResult(
  jobName: string,
  trialDir: string,
  jobDir: string,
  logLines: string[],
  result: Record<string, unknown>,
): Promise<NativeTrialOutcome> {
  await writeFile(join(trialDir, "trial.log"), logLines.join("\n"));
  await writeFile(join(trialDir, "result.json"), JSON.stringify(result, null, 2));
  const job = {
    job_name: jobName,
    started_at: result.started_at,
    finished_at: result.finished_at,
    trial_results: [result],
  };
  await writeFile(join(jobDir, "result.json"), JSON.stringify(job, null, 2));
  return { trialDir, result };
}
