/** The live feed carries only these labels, never transcript text or tool payloads. */
export const trialActions = ["command", "edit", "tool", "search", "delegate"] as const;
export type TrialAction = (typeof trialActions)[number];
export const trialPhases = ["preparing", "solving", "grading"] as const;
type TrialPhase = (typeof trialPhases)[number];
export const maxTrialActions = 24;

export interface TrialActivity {
  phase: TrialPhase;
  /** Recent action categories in order, including repeated actions. */
  actions: TrialAction[];
}

export interface LiveTrial {
  phase: TrialPhase | "queued" | "waiting" | "awaiting-grading" | "finished";
  actions: TrialAction[];
}
