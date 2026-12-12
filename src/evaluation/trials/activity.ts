import {
  maxTrialActions,
  type TrialActivity,
  trialActions,
  trialPhases,
} from "../../contracts/trial-activity.js";

const MARKER = "SELFBENCH_ACTIVITY ";
const MAX_LOG_TAIL = 200_000;

/** Separate fixed markers from Harbor's log before either is added to its bounded buffer. */
export function trialActivityStream() {
  let line = "";
  let log = "";
  let inLongLine = false;
  let marker = false;
  let activity: TrialActivity = { phase: "preparing", actions: [] };
  const append = (text: string) => {
    log = `${log}${text}`.slice(-MAX_LOG_TAIL);
  };
  const event = (kind: string) => {
    const phase = trialPhases.find((value) => value === kind);
    const action = trialActions.find((value) => value === kind);
    if (phase && phase !== activity.phase) activity = { ...activity, phase };
    if (action && activity.phase === "solving")
      activity = { ...activity, actions: [...activity.actions, action].slice(-maxTrialActions) };
  };
  return {
    snapshot: () => activity,
    // Flush an unfinished diagnostic line only once Harbor has exited.
    log: (final = false) =>
      final && !marker && !line.startsWith(MARKER) ? `${log}${line}`.slice(-MAX_LOG_TAIL) : log,
    push(stream: "stdout" | "stderr", chunk: string) {
      if (stream === "stderr") {
        append(chunk);
        return;
      }
      const parts = chunk.split("\n");
      for (const [index, part] of parts.entries()) {
        if (!inLongLine) {
          line += part;
          marker = line.startsWith(MARKER);
          if (line.length > MAX_LOG_TAIL) {
            if (!marker) append(line);
            inLongLine = true;
            line = "";
          }
        } else if (!marker) append(part);
        if (index < parts.length - 1) {
          if (!marker) append(`${line}\n`);
          else if (!inLongLine) event(line.slice(MARKER.length).trimEnd());
          line = "";
          marker = false;
          inLongLine = false;
        }
      }
    },
  };
}
