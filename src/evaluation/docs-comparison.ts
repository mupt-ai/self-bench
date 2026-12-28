import { type EvaluationTrial, evaluationTaskKey } from "../contracts/evaluation.js";
import { eligibleTrial } from "./eligible.js";
import { trialOutcome } from "./scoring.js";

/** Direction is a property of the snapshot, not the order a batch finished in. */
export function docsSide(condition?: string) {
  if (!condition) return { group: "baseline", side: "before" } as const;
  const label = condition.replace(/ [a-f0-9]{10}$/, "");
  if (label === "With Docs") return { group: "baseline", side: "after" } as const;
  const match = /^(PR \d+|Docs|dari-docs(?: [a-f0-9]{10})?(?: #\d+)?) (before|after)$/i.exec(label);
  return (
    match &&
    ({ group: match[1], side: match[2]?.toLowerCase() === "before" ? "before" : "after" } as const)
  );
}

function outcome(trial?: EvaluationTrial) {
  if (!trial) return "missing";
  if (trial.status === "completed") {
    if (trial.error || trial.modelVerified === false) return "error";
    if (!eligibleTrial(trial)) return "unscored";
  }
  return trialOutcome(trial);
}

function index(trials: readonly EvaluationTrial[]) {
  const map = new Map<string, EvaluationTrial>();
  for (const trial of trials) {
    const key = evaluationTaskKey(trial.runId, trial.taskId);
    if (map.has(key)) throw new Error("Duplicate task in documentation comparison.");
    map.set(key, trial);
  }
  return map;
}

/** One model and harness in one batch. Never borrow a missing result from another run. */
export function compareDocs(before: readonly EvaluationTrial[], after: readonly EvaluationTrial[]) {
  const left = index(before);
  const right = index(after);
  const counts = { improved: 0, regressed: 0, unchanged: 0, inconclusive: 0 };
  let paired = 0;
  let beforePassed = 0;
  let afterPassed = 0;
  const tasks = Array.from(new Map([...left, ...right]), ([key, { runId, taskId }]) => {
    const a = outcome(left.get(key));
    const b = outcome(right.get(key));
    let change: keyof typeof counts = "inconclusive";
    if ((a === "passed" || a === "failed") && (b === "passed" || b === "failed")) {
      paired++;
      if (a === "passed") beforePassed++;
      if (b === "passed") afterPassed++;
      change = a === b ? "unchanged" : b === "passed" ? "improved" : "regressed";
    }
    counts[change]++;
    return { runId, taskId, before: a, after: b, change } as const;
  });
  return { paired, beforePassed, afterPassed, counts, tasks };
}
