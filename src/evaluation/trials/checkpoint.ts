import type { TrialActivity } from "../../contracts/trial-activity.js";
import type { EvaluationTrial } from "../types.js";
import type { trialActivityStream } from "./activity.js";
import { collectOutput, trialLog } from "./output.js";
import { transcriptSteps } from "./transcript.js";

/** Keep the existing diagnostic checkpoint for a stopped worker, separate from the safe feed. */
export function trialCheckpoint(
  trial: EvaluationTrial,
  jobs: string,
  stream: ReturnType<typeof trialActivityStream>,
  redact: (text: string) => string,
  save: () => Promise<void>,
  saveActivity: (activity: TrialActivity) => Promise<void>,
  interval: number,
) {
  let previousActivity = stream.snapshot();
  let lastActivity = 0;
  let lastCheckpoint = 0;
  let previousOutput = "";
  return async () => {
    const activity = stream.snapshot();
    const now = Date.now();
    if (now - lastCheckpoint >= interval) {
      const output = await collectOutput(jobs);
      const files = new Map(
        [...output].map(([name, text]) => [
          name,
          redact(name.endsWith(".json") ? text : text.slice(0, text.lastIndexOf("\n") + 1)),
        ]),
      );
      const log = stream.log();
      trial.log = trialLog(redact(log.slice(0, log.lastIndexOf("\n") + 1)), files);
      trial.steps = transcriptSteps(files) ?? trial.steps;
      trial.activity = activity;
      const snapshot = JSON.stringify([trial.log, trial.steps]);
      if ((trial.log || trial.steps.length > 0) && snapshot !== previousOutput) {
        await save();
        previousOutput = snapshot;
        previousActivity = activity;
        lastActivity = now;
      }
      lastCheckpoint = now;
    }
    if (activity === previousActivity) return;
    if (activity.phase === previousActivity.phase && now - lastActivity < interval) return;
    await saveActivity(activity);
    previousActivity = activity;
    lastActivity = now;
  };
}
