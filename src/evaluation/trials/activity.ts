import {
  maxTrialActions,
  type TrialAction,
  type TrialActivity,
} from "../../contracts/trial-activity.js";
import type { EvaluationTrial } from "../types.js";

/** Store phases promptly, and batch action-only changes at the trial's normal progress interval. */
export function trackTrialActivity(
  trial: EvaluationTrial,
  save: (activity: TrialActivity) => Promise<void>,
  interval: number,
) {
  let current: TrialActivity = { phase: "preparing", actions: [] };
  let lastSaved = current;
  let savedAt = 0;
  trial.activity = current;
  return {
    record(event: TrialActivity["phase"] | TrialAction) {
      if (event === "preparing" || event === "solving" || event === "grading") {
        current = { ...current, phase: event };
      } else if (current.phase === "solving") {
        current = { ...current, actions: [...current.actions, event].slice(-maxTrialActions) };
      }
    },
    async publish(final = false) {
      const snapshot = current;
      if (snapshot === lastSaved) return;
      const now = Date.now();
      if (!final && snapshot.phase === lastSaved.phase && now - savedAt < interval) return;
      await save(snapshot);
      trial.activity = lastSaved = snapshot;
      savedAt = now;
    },
  };
}
