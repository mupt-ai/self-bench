import { ArrowRight } from "lucide-react";
import { harnessLabel } from "../../../../src/gateway/routing";
import type { PreviewRow, Score } from "../../../../src/public/release-preview";
import { dollars, percent } from "../../../../src/public/setting-table";
import { thinkingLabel } from "../evaluation/run-presentation";
import { InfoTooltip } from "../primitives/tooltip";
import { DataTable } from "../primitives/ui";
import { type Choice, takesNew } from "./publish-choice";
import { Tick } from "./SettingsPicker";

const accuracy = (score: Score) => percent(score.accuracy);
const passed = (score: Score) => `${score.passed} / ${score.tasks}`;
const cost = (score: Score) => (score.costedTasks > 0 ? dollars(score.costPerTaskUsd) : "—");

/**
 * One figure of a row: what the public sees, and `→ new` when the results give another. The one
 * that publishing puts on the page is bright; the other is faint. Never told apart by hue.
 */
function Figure({
  row,
  updates,
  format,
}: {
  row: PreviewRow;
  updates: boolean;
  format: (score: Score) => string;
}) {
  const { published, next } = row;
  if (!published)
    return <span className={updates ? "" : "text-faint"}>{next ? format(next) : "—"}</span>;
  if (!next || format(next) === format(published))
    return <span>{format(updates && next ? next : published)}</span>;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <span className={updates ? "text-faint" : "font-medium"}>{format(published)}</span>
      <ArrowRight aria-label="now" className="size-3 text-faint" />
      <span className={updates ? "font-medium" : "text-faint"}>{format(next)}</span>
    </span>
  );
}

function statusOf(row: PreviewRow, choice: Choice): string {
  const ticked = choice.ticked.has(row.key);
  const selected = takesNew(choice, row) || !row.published ? row.next : row.published;
  if (ticked && selected?.hidden) return "Hidden from Public Results";
  if (!row.published) return ticked ? "Will Be Added" : "Not Public";
  if (!ticked) return "Will Be Removed";
  if (takesNew(choice, row)) {
    if (!row.next) return "No Results on These Tasks";
    return row.changed ? "Will Be Updated" : "Public";
  }
  return row.changed ? "Public, Results Changed" : "Public";
}

/**
 * One row per configuration: ticked when it is to be public, with what the public sees beside
 * what the workspace's results give now.
 */
export function PublishTable({
  rows,
  choice,
  disabled,
  onChange,
}: {
  rows: readonly PreviewRow[];
  choice: Choice;
  disabled: boolean;
  onChange(choice: Choice): void;
}) {
  const toggled = (set: ReadonlySet<string>, key: string, on: boolean) => {
    const next = new Set(set);
    if (on) next.add(key);
    else next.delete(key);
    return next;
  };
  // Scoring on the current tasks gives every row its new score, so there is nothing to pick.
  const picks = choice.cohort === "published" && rows.some((row) => row.changed);
  return (
    <DataTable>
      <thead>
        <tr>
          <th className="w-px">
            <span className="sr-only">Public</span>
          </th>
          <th>Model</th>
          <th>Harness</th>
          <th>Reasoning</th>
          <th>Passed</th>
          <th>Accuracy</th>
          <th>Cost / Task</th>
          <th>Status</th>
          {picks && (
            <th>
              <span className="flex items-center gap-1.5">
                Update
                <InfoTooltip label="Tick to replace a public score with the new one. Unticked rows keep the score the public sees." />
              </span>
            </th>
          )}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const name = `${row.label}, ${harnessLabel(row.harness)}, ${thinkingLabel(row.reasoningLevel)}`;
          const updates = takesNew(choice, row);
          const figure = { row, updates };
          // Tasks without a graded result count against its accuracy, so say when there are some.
          const shown = updates || !row.published ? row.next : row.published;
          const partial = shown && shown.graded < shown.tasks ? shown : undefined;
          return (
            <tr key={row.key}>
              <td>
                <Tick
                  id={`public-${row.key}`}
                  aria-label={`Public: ${name}`}
                  checked={choice.ticked.has(row.key)}
                  // A configuration with nothing graded can't be added.
                  disabled={disabled || (!row.published && !row.next)}
                  onChange={(on) =>
                    onChange({
                      ...choice,
                      ticked: toggled(choice.ticked, row.key, on),
                      update: on ? choice.update : toggled(choice.update, row.key, false),
                    })
                  }
                />
              </td>
              <td className="font-medium">{row.label}</td>
              <td className="text-muted-foreground">{harnessLabel(row.harness)}</td>
              <td className="text-muted-foreground">{thinkingLabel(row.reasoningLevel)}</td>
              <td className="font-mono tabular-nums">
                <Figure {...figure} format={passed} />
                {partial && <small className="font-sans">{partial.graded} Graded</small>}
              </td>
              <td className="font-mono tabular-nums">
                <Figure {...figure} format={accuracy} />
              </td>
              <td className="font-mono tabular-nums">
                <Figure {...figure} format={cost} />
              </td>
              <td className="text-muted-foreground">
                {shown?.hidden && choice.ticked.has(row.key) ? (
                  <span className="inline-flex items-center gap-1.5">
                    {statusOf(row, choice)}
                    <InfoTooltip label="Only settings with eligible graded results on every task appear publicly." />
                  </span>
                ) : (
                  statusOf(row, choice)
                )}
                {row.changed &&
                  row.published &&
                  row.next &&
                  passed(row.published) === passed(row.next) &&
                  cost(row.published) === cost(row.next) && (
                    <small>Same score, different results by task</small>
                  )}
              </td>
              {picks && (
                <td>
                  {row.changed && (
                    <Tick
                      id={`update-${row.key}`}
                      aria-label={`Update: ${name}`}
                      checked={choice.update.has(row.key)}
                      disabled={disabled || !choice.ticked.has(row.key)}
                      onChange={(on) =>
                        onChange({ ...choice, update: toggled(choice.update, row.key, on) })
                      }
                    />
                  )}
                </td>
              )}
            </tr>
          );
        })}
      </tbody>
    </DataTable>
  );
}
