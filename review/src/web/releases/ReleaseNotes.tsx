import { CircleAlert } from "lucide-react";
import React from "react";
import { Link } from "react-router";
import { UNSOLVED_MINIMUM } from "../../../../src/public/release-rule";
import { plural } from "../api";
import { InfoTooltip } from "../primitives/tooltip";
import { taskPath } from "../task/review-queue";
import type { ReleaseView } from "./api";
import type { CohortChoice, Selection } from "./selection";

/** Cohort selector: fixed cohort by default, with intersection clearly labeled exploratory. */
export function CohortSelector({
  value,
  currentTasks,
  allTasks,
  disabled,
  onChange,
}: {
  value: CohortChoice;
  currentTasks: number;
  allTasks: number;
  disabled: boolean;
  onChange(next: CohortChoice): void;
}) {
  const options: { id: CohortChoice; label: string }[] = [
    ...(currentTasks > 0
      ? [{ id: "current" as const, label: `Current Release (${currentTasks})` }]
      : []),
    { id: "all", label: `All Approved (${allTasks})` },
    { id: "intersection", label: "Shared Tasks (Exploratory)" },
  ];
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        Scoring Cohort
        <InfoTooltip label="Fixed cohorts pin every setting's accuracy to the same task denominator so partial runs never alter other models' scores. Shared Tasks (Exploratory) intersects tasks every ticked setting graded." />
      </span>
      <fieldset aria-label="Scoring Cohort" className="flex flex-wrap gap-1.5 border-0 p-0">
        {options.map((option) => {
          const active = value === option.id;
          return (
            <button
              key={option.id}
              type="button"
              aria-pressed={active}
              disabled={disabled}
              onClick={() => onChange(option.id)}
              className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-40 ${
                active
                  ? "border-foreground bg-foreground text-background"
                  : "border-input bg-card text-muted-foreground hover:border-foreground/40 hover:text-foreground"
              }`}
            >
              {option.label}
            </button>
          );
        })}
      </fieldset>
    </div>
  );
}

/** What changes against the current release, as short notes above the summary line. */
export function Notes({ view, selection }: { view: ReleaseView; selection: Selection }) {
  // Added and left-out tasks only mean something against a current release.
  const since = view.current !== null;
  const lines = [
    selection.mode === "fixed" &&
      selection.partialSettings > 0 &&
      `${plural(selection.partialSettings, "ticked setting")} has partial coverage on this fixed cohort (ungraded tasks count against its accuracy)`,
    selection.mode === "intersection" &&
      "Exploratory intersection: adding a partial setting shrinks the cohort and changes other models' accuracy",
    since &&
      selection.added.new > 0 &&
      `${plural(selection.added.new, "new task")} since the last release`,
    since && selection.added.returning > 0 && plural(selection.added.returning, "returning task"),
    since &&
      selection.droppedFromCurrent > 0 &&
      `${plural(selection.droppedFromCurrent, "task")} of the current release left out`,
    view.preview.unrun > 0 && `${plural(view.preview.unrun, "approved task")} no setting has run`,
  ].filter((line): line is string => !!line);
  if (lines.length === 0) return null;
  return (
    <ul className="list-disc space-y-0.5 pl-5 text-sm text-muted-foreground">
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
}

/**
 * Chosen tasks no setting passed, though enough ran them: their hidden tests may fail correct
 * solutions. Only a warning; the releaser decides what to do with them.
 */
export function Unsolved({
  view,
  selection,
  repo,
}: {
  view: ReleaseView;
  selection: Selection;
  repo: string;
}) {
  const tasks = selection.unsolved.flatMap((index) => view.preview.tasks[index] ?? []);
  if (tasks.length === 0) return null;
  const shown = tasks.slice(0, 10);
  const remaining = tasks.length - shown.length;
  return (
    <div className="flex items-start gap-2 text-sm text-foreground">
      <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
      <p className="min-w-0">
        No setting passed {plural(tasks.length, "task")}, though {UNSOLVED_MINIMUM} or more ran
        each. Check their hidden tests before releasing:{" "}
        {shown.map((task, position) => (
          <React.Fragment key={task.key}>
            {position > 0 && ", "}
            <Link
              to={taskPath(repo, task)}
              // A new tab, so the dialog keeps its ticks while the tests are checked.
              target="_blank"
              rel="noreferrer"
              className="font-mono text-xs underline decoration-foreground/25 underline-offset-4 hover:decoration-foreground"
              title={`None of the ${task.unsolved} settings with an eligible result on this task passed`}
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
