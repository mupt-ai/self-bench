import type { EvaluationTrial } from "../contracts/evaluation.js";
import type {
  EvaluationBlockedCategory,
  TrialGuardOutcome,
} from "../contracts/evaluation-guard.js";

export type FailureKind =
  | "infra_transient"
  | "infra_fatal"
  | "judge_transient"
  | "judge_fatal"
  | "task_failure";

const JUDGE_FATAL_RE =
  /\b424\b|failed dependency|judge.*(?:cannot serve|incompatible|refused|requires|needs|not configured|credential is missing)|(?:dari connection|dari link).*(?:cannot serve|unavailable|gone|outside claude code|not configured)/i;
const AUTH_ERROR_RE =
  /\b401\b|\b403\b|unauthorized|forbidden|invalid api key|authentication failed/i;
const TRANSIENT_RE =
  /toomanyrequests|pull rate limit|rate limit|too many requests|\b429\b|\b502\b|\b503\b|\b504\b|econnreset|etimedout|econnrefused|socket hang up|service unavailable|bad gateway|temporarily unavailable|cannot connect to the docker daemon|connection refused|(?:modal|e2b|daytona|vercel|sandbox).*(?:unavailable|timed out|timeout|rate limit)|timed out|timeout/i;
const VERIFIER_UNAVAILABLE_RE =
  /no verifier scores|reward.*not found|harbor regrade exited|harbor regrade did not produce/i;
const INFRA_FATAL_RE =
  /sandbox credential|credential unavailable|not enabled on this worker|insufficient quota|model gateway is not configured/i;

/** Classifies an unscored trial failure into shared outage vs single-task failure. */
export function classifyTrialFailure(outcome: TrialGuardOutcome): FailureKind {
  const error = outcome.error ?? "";
  if (JUDGE_FATAL_RE.test(error)) return "judge_fatal";
  if (outcome.phase === "grade") {
    if (AUTH_ERROR_RE.test(error)) return "judge_fatal";
    if (TRANSIENT_RE.test(error) || VERIFIER_UNAVAILABLE_RE.test(error)) return "judge_transient";
    return "task_failure";
  }
  if (outcome.phase === "solve" && error === "Codex provider authentication failed")
    return "infra_fatal";
  if (VERIFIER_UNAVAILABLE_RE.test(error)) return "judge_transient";
  if (
    TRANSIENT_RE.test(error) ||
    /^(?:fetch failed(?: \(\w+\))?$|Pi setup failed .*: (?:fetch failed|network connection lost|socket hang up))/i.test(
      error,
    )
  )
    return "infra_transient";
  if (INFRA_FATAL_RE.test(error) || (outcome.phase === "prepare" && AUTH_ERROR_RE.test(error))) {
    return "infra_fatal";
  }
  return "task_failure";
}

/**
 * Determines which phase, if any, can be safely retried without duplicating paid solver work.
 * Paid solves without persisted `solverArchiveKey` are never retried automatically.
 */
export function canRetrySafely(
  outcome: TrialGuardOutcome,
): "grade-only" | "prepare-and-solve" | "none" {
  if (outcome.phase === "grade" && outcome.solverArchiveKey) return "grade-only";
  if (!outcome.solverStarted && (outcome.phase === "prepare" || outcome.phase === "solve")) {
    return "prepare-and-solve";
  }
  return "none";
}

export function categoryForFailure(kind: FailureKind): EvaluationBlockedCategory {
  if (kind === "judge_fatal" || kind === "judge_transient") return "judge";
  if (kind === "infra_fatal" || kind === "infra_transient") return "infra";
  return "probe";
}

export function summarizeBlockReason(
  category: EvaluationBlockedCategory,
  error: string | undefined,
): string {
  const line = (error ?? "").trim().split("\n")[0]?.trim() ?? "";
  const clipped = line.length > 240 ? `${line.slice(0, 239)}…` : line;
  if (clipped) return clipped;
  if (category === "judge") return "Judge grading failed; paused before scheduling more trials.";
  if (category === "infra") {
    return "Shared sandbox or image infrastructure failed; paused before scheduling more trials.";
  }
  return "Probe trial did not produce a graded score; fanout paused.";
}

/** Summarizes a completed or failed trial into its compact workflow guard outcome. */
export function solverTrialOutcome(
  trial: Pick<
    EvaluationTrial,
    "status" | "error" | "solverArchiveKey" | "verifierTimedOut" | "agentTimedOut" | "cyberBlocked"
  >,
  options: { readonly needsGrading: boolean; readonly solverStarted: boolean },
): TrialGuardOutcome {
  if (options.needsGrading) {
    return {
      outcome: "unproven",
      phase: "solve",
      solverStarted: true,
      ...(trial.solverArchiveKey ? { solverArchiveKey: trial.solverArchiveKey } : {}),
    };
  }
  if (trial.status === "completed") {
    const unproven = Boolean(trial.verifierTimedOut || trial.agentTimedOut || trial.cyberBlocked);
    return { outcome: unproven ? "unproven" : "graded", phase: "grade", solverStarted: true };
  }
  return {
    outcome: "failed",
    phase: options.solverStarted ? "solve" : "prepare",
    ...(trial.error ? { error: trial.error } : {}),
    solverStarted: options.solverStarted,
    ...(trial.solverArchiveKey ? { solverArchiveKey: trial.solverArchiveKey } : {}),
  };
}
