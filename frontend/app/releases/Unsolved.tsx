import { CircleAlert } from "lucide-react";
import React from "react";
import { Link } from "react-router";
import type { PreviewCohort } from "../../../src/public/release-preview";
import { UNSOLVED_MINIMUM } from "../../../src/public/release-rule";
import { plural } from "../../shared/api/client";
import { taskPath } from "../task/review-queue";

/**
 * Tasks no setting passed, though enough ran them: their hidden tests may fail correct
 * solutions. Only a warning; the publisher decides what to do with them.
 */
export function Unsolved({ tasks, repo }: { tasks: PreviewCohort["unsolved"]; repo: string }) {
  if (tasks.length === 0) return null;
  const shown = tasks.slice(0, 10);
  const remaining = tasks.length - shown.length;
  return (
    <div className="flex items-start gap-2 text-sm text-foreground">
      <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
      <p className="min-w-0">
        No setting passed {plural(tasks.length, "task")}, though {UNSOLVED_MINIMUM} or more ran
        each. Check their hidden tests before publishing:{" "}
        {shown.map((task, position) => (
          <React.Fragment key={task.key}>
            {position > 0 && ", "}
            <Link
              to={taskPath(repo, task)}
              // A new tab, so the page keeps its ticks while the tests are checked.
              target="_blank"
              rel="noreferrer"
              className="font-mono text-xs underline decoration-foreground/25 underline-offset-4 hover:decoration-foreground"
              title={`None of the ${task.settings} settings with an eligible result on this task passed`}
            >
              {task.taskId}
            </Link>
          </React.Fragment>
        ))}
        {remaining > 0 && `, and ${remaining} more`}.
      </p>
    </div>
  );
}
