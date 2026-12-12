import type { LiveTrial, TrialAction } from "../../../../src/contracts/trial-activity";
import { InfoTooltip } from "../primitives/tooltip";

const phases: Record<LiveTrial["phase"], string> = {
  queued: "Queued",
  preparing: "Preparing Trial",
  solving: "Solver Running",
  grading: "Grading Trial",
  "awaiting-grading": "Waiting for Grading",
  waiting: "Waiting for Activity",
  finished: "Finished",
};

const actions: Record<TrialAction, string> = {
  command: "Started a Command",
  edit: "Attempted a File Edit",
  tool: "Called a Tool",
  search: "Searched the Web",
  delegate: "Called a Subagent Tool",
};

export function LiveTrialActivity({ activity }: { activity: LiveTrial }) {
  return (
    <section aria-labelledby="trial-activity-heading" className="border border-border bg-card">
      <div className="flex items-center justify-between gap-4 border-b border-border px-4 py-3">
        <div className="flex items-center gap-1.5">
          <h3 id="trial-activity-heading" className="text-sm font-medium">
            Live Activity
          </h3>
          <InfoTooltip
            label="About Live Activity"
            content="Tool categories are shown where supported. Commands, arguments, and output are not shown live."
          />
        </div>
        <span role="status" className="text-xs text-muted-foreground">
          {phases[activity.phase]}
        </span>
      </div>
      {activity.actions.length ? (
        <ol
          aria-label="Recent Tool Actions"
          className="max-h-64 divide-y divide-border overflow-auto"
        >
          {activity.actions.map((action, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: Repeated actions have no identity.
            <li key={index} className="px-4 py-2 text-sm text-foreground">
              {actions[action]}
            </li>
          ))}
        </ol>
      ) : (
        <p className="px-4 py-3 text-sm text-muted-foreground">No tool actions reported yet.</p>
      )}
    </section>
  );
}
