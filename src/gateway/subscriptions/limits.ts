// How much of a private account's plan is used, shared with the web app and the CLI, so no Node
// imports.

/** One quota window of a plan: its length, the share used (0 to 1), and when it resets. */
interface LimitWindow {
  readonly minutes: number;
  /** Set when the window meters one model family rather than the whole plan. */
  readonly modelFamily?: string;
  readonly utilization: number;
  readonly resetsAt: string;
}

/** An account's windows as its provider reports them now, or why they could not be read. */
export interface AccountLimits {
  readonly id: string;
  readonly name: string;
  readonly subscription: string;
  /** Shortest first; empty when the provider reports none. */
  readonly limits: readonly LimitWindow[];
  readonly error?: string;
}

const DAY = 24 * 60;

/** What to call a window: 5 Hour, Weekly, Monthly, Claude Fable Weekly. */
export function windowLabel(minutes: number, modelFamily?: string): string {
  const length =
    minutes === 7 * DAY
      ? "Weekly"
      : minutes === 30 * DAY
        ? "Monthly"
        : minutes % DAY === 0
          ? `${minutes / DAY} Day`
          : minutes % 60 === 0
            ? `${minutes / 60} Hour`
            : `${minutes} Minute`;
  return modelFamily === "fable" ? `Claude Fable ${length}` : length;
}
