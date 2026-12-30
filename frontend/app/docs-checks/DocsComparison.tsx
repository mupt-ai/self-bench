import { useState } from "react";
import { evaluationTaskKey } from "../../../src/contracts/evaluation";
import { harnessLabel } from "../../../src/contracts/harnesses";
import { compareDocs, docsSide } from "../../../src/evaluation/docs-comparison";
import type { EvaluationRun } from "../../shared/api/evaluation";
import { DataTable, SectionHeader, Select } from "../../shared/ui/ui";
import { momentLabel, outcomeLabels } from "../evaluation/results-presentation";

type Batch = {
  key: string;
  label: string;
  baseline: boolean;
  before?: EvaluationRun;
  after?: EvaluationRun;
};

// The list contains run summaries (including trials), newest first. Snapshot names
// carry the direction; only batchId identifies a single check across reruns.
function comparisons(runs: readonly EvaluationRun[]) {
  const groups = new Map<string, EvaluationRun[]>();
  for (const run of runs) {
    if (!run.batchId) continue;
    const batch = groups.get(run.batchId) ?? [];
    batch.push(run);
    groups.set(run.batchId, batch);
  }
  const batches: Batch[] = [];
  for (const [key, group] of groups) {
    const [first] = group;
    const harness = first.harnesses[0];
    if (
      group.length > 2 ||
      !group.some((run) => run.trials.length) ||
      !harness ||
      group.some(
        (run) =>
          run.model !== first.model ||
          run.modelName !== first.modelName ||
          run.thinking !== first.thinking ||
          run.harnesses.length !== 1 ||
          run.harnesses[0] !== harness ||
          run.trials.some((trial) => trial.harness !== harness),
      )
    )
      continue;
    const snapshot = (run: EvaluationRun) =>
      docsSide(run.condition?.environment?.name ?? run.condition?.name);
    const name = snapshot(first)?.group;
    if (!name || group.some((run) => snapshot(run)?.group !== name)) continue;
    const before = group.find((run) => snapshot(run)?.side === "before");
    const after = group.find((run) => snapshot(run)?.side === "after");
    const baseline = name === "baseline";
    if ((baseline && !after) || group.some((run) => run !== before && run !== after)) continue;
    const pr = /(?:PR |#)(\d+)$/.exec(name)?.[1];
    batches.push({
      key,
      before,
      after,
      baseline,
      label: `${pr ? `PR #${pr}` : baseline ? "With Docs" : "Dari Docs"} · ${key.slice(0, 8)} · ${first.modelLabel} · ${harnessLabel(harness)} · ${momentLabel(first.createdAt)}`,
    });
  }
  return batches;
}

const labels = { ...outcomeLabels, missing: "Missing" };
const changes = {
  improved: ["Improved", "text-success"],
  regressed: ["Regressed", "text-destructive"],
  unchanged: ["Unchanged", "text-muted-foreground"],
  inconclusive: ["Inconclusive", "text-warning"],
};

export function DocsComparison({
  runs,
  titles,
}: {
  runs: readonly EvaluationRun[];
  /** Dataset task titles by evaluationTaskKey; a task without one shows its ID. */
  titles?: ReadonlyMap<string, string>;
}) {
  const [selected, select] = useState("");
  const batches = comparisons(runs);
  const batch = batches.find(({ key }) => key === selected) ?? batches[0];
  if (!batch) return null;
  const { tasks, paired, beforePassed, afterPassed } = compareDocs(
    batch.before?.trials ?? [],
    batch.after?.trials ?? [],
  );
  const rows = tasks.map((task) => ({
    ...task,
    name: titles?.get(evaluationTaskKey(task.runId, task.taskId)) ?? task.taskId,
  }));
  const names = new Set<string>();
  const repeated = new Set<string>();
  for (const { name } of rows) {
    if (names.has(name)) repeated.add(name);
    names.add(name);
  }
  return (
    <section className="mb-6 min-w-0">
      <SectionHeader
        title="Task Comparison"
        description="Only tasks graded on both sides of the same batch can show a change."
      >
        <Select
          aria-label="Comparison Batch"
          value={batch.key}
          onChange={(event) => select(event.target.value)}
        >
          {batches.map(({ key, label }) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </Select>
      </SectionHeader>
      <p className="my-2 text-sm">
        {paired
          ? `${beforePassed}/${paired} → ${afterPassed}/${paired} passed`
          : "No paired scores yet"}{" "}
        · {tasks.length - paired} inconclusive
      </p>
      <DataTable
        aria-label="Task Comparison"
        className="max-sm:block max-sm:[&_thead]:block max-sm:[&_tbody]:block max-sm:[&_tr]:grid max-sm:[&_tr]:grid-cols-3 max-sm:[&_th:first-child]:sr-only max-sm:[&_td:first-child]:col-span-3 max-sm:[&_td:first-child]:pb-0 max-sm:[&_td:not(:first-child)]:border-0 max-sm:[&_td]:px-2 max-sm:[&_th]:px-2"
      >
        <thead>
          <tr>
            <th>Task</th>
            <th>{!batch.baseline ? "Before" : "Without Docs"}</th>
            <th>{!batch.baseline ? "After" : "With Docs"}</th>
            <th>Change</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ taskId, name, runId, before, after, change }) => {
            const [label, tone] = changes[change];
            return (
              <tr key={evaluationTaskKey(runId, taskId)}>
                <td className="[overflow-wrap:anywhere]">
                  {name}
                  {repeated.has(name) && <small>{runId}</small>}
                </td>
                <td>{labels[before]}</td>
                <td>{labels[after]}</td>
                <td className={tone}>{label}</td>
              </tr>
            );
          })}
        </tbody>
      </DataTable>
    </section>
  );
}
