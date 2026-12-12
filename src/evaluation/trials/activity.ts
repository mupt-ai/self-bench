import {
  maxTrialActions,
  type TrialActivity,
  trialActions,
  trialPhases,
} from "../../contracts/trial-activity.js";

/** Harbor emits one fixed label per line; drop other lines, even across chunk boundaries. */
export function trialActivityStream() {
  let line = "";
  let skip = false;
  let activity: TrialActivity = { phase: "preparing", actions: [] };
  return {
    snapshot: () => activity,
    push(chunk: string) {
      for (const [index, part] of chunk.split("\n").entries()) {
        if (index > 0) {
          if (!skip && line.startsWith("SELFBENCH_ACTIVITY ")) {
            const kind = line.slice("SELFBENCH_ACTIVITY ".length).trimEnd();
            const phase = trialPhases.find((value) => value === kind);
            const action = trialActions.find((value) => value === kind);
            if (phase && phase !== activity.phase) activity = { ...activity, phase };
            if (action && activity.phase === "solving")
              activity = {
                ...activity,
                actions: [...activity.actions, action].slice(-maxTrialActions),
              };
          }
          line = "";
          skip = false;
        }
        if (!skip && line.length + part.length <= 64) line += part;
        else skip = true;
      }
    },
  };
}
