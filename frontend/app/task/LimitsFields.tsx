import type React from "react";
import { InfoTooltip } from "../../shared/ui/tooltip";
import { Notice } from "../../shared/ui/ui";

/** One limit: its name, what it does, its control, and what is wrong with what was typed. */
export function Field({
  name,
  hint,
  issue,
  action,
  children,
}: {
  name: string;
  hint: string;
  issue: string | undefined;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="grid min-w-0 content-start gap-2">
      <span className="flex min-h-6 items-center gap-1.5 text-[13px] font-medium">
        {name} <InfoTooltip label={hint} />
        {action && <span className="ml-auto">{action}</span>}
      </span>
      {children}
      {issue && <p className="text-xs leading-5 text-destructive">{issue}</p>}
    </div>
  );
}

/** Tasks that could not be read or changed, and why. */
export function Failures({
  title,
  tasks,
}: {
  title: string;
  tasks: readonly { taskId: string; error: string }[];
}) {
  return (
    <Notice>
      <div>
        <p>{title}</p>
        <ul className="mt-1 list-inside list-disc">
          {tasks.map(({ taskId, error }) => (
            <li key={taskId}>
              {taskId}: {error}
            </li>
          ))}
        </ul>
      </div>
    </Notice>
  );
}
