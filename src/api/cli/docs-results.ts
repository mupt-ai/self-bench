import type { EvaluationRun } from "../../contracts/evaluation.js";
import type { runBatchProgress } from "../../evaluation/batches/progress.js";
import { compareDocs, docsSide } from "../../evaluation/docs-comparison.js";
import { requestJson } from "./api-client.js";
import type { Values } from "./args.js";
import { print, table } from "./output.js";

type Batch = ReturnType<typeof runBatchProgress>;
type Run = Batch["runs"][number];

// Snapshot labels include a content hash. Never infer the direction from run order.
function sides({ runs }: Batch) {
  const before = runs.find((r) => docsSide(r.condition)?.side === "before");
  const after = runs.find((r) => docsSide(r.condition)?.side === "after");
  if (
    runs.length !== 2 ||
    !before ||
    !after ||
    before.id === after.id ||
    docsSide(before.condition)?.group !== docsSide(after.condition)?.group ||
    before.subagent !== after.subagent ||
    before.model !== after.model ||
    before.thinking !== after.thinking ||
    before.harnesses.length !== 1 ||
    after.harnesses.length !== 1 ||
    before.harnesses[0] !== after.harnesses[0]
  )
    throw new Error("Expected one matching pair from sbench docs run.");
  return { before, after };
}

export async function docsResults(values: Values, target: string, batchId: string) {
  if (!/^[\w-]+$/.test(batchId)) throw new Error("Specify --batch ID.");
  const base = `${target}/evaluations`;
  const batch = (await requestJson(`${base}/batches/${batchId}`)) as unknown as Batch;
  if (batch.id !== batchId) throw new Error("Unexpected batch ID.");
  const { before, after } = sides(batch);
  async function trials(run: Run) {
    if (run.status === "pending") return [];
    const detail = (await requestJson(
      `${base}/${encodeURIComponent(run.id)}`,
    )) as unknown as EvaluationRun;
    if (detail.id !== run.id || detail.batchId !== batchId)
      throw new Error(`Evaluation ${run.id} does not match batch ${batchId}.`);
    if (detail.trials.some((t) => t.harness !== run.harnesses[0]))
      throw new Error(`Unexpected harness in evaluation ${run.id}.`);
    return detail.trials;
  }
  const [left, right] = await Promise.all([trials(before), trials(after)]);
  const { beforePassed, afterPassed, counts, tasks, paired } = compareDocs(left, right);
  const side = (run: Run, passed: number) => ({
    id: run.id,
    condition: run.condition ?? "Without Docs",
    status: run.status,
    passed,
  });
  const report = {
    batchId,
    model: before.model,
    harness: before.harnesses[0],
    before: side(before, beforePassed),
    after: side(after, afterPassed),
    counts,
  };
  print(values, { ...report, paired, tasks }, () => {
    const score = (s: typeof report.before) =>
      `${s.condition} (${s.status}): ${paired ? `${s.passed}/${paired}` : "unscored"}`;
    return [
      `Batch ${batchId} · ${report.model} · ${report.harness}`,
      `${score(report.before)} → ${score(report.after)}`,
      table(tasks, [
        ["TASK", (t) => `${t.runId}/${t.taskId}`],
        ["BEFORE", (t) => t.before],
        ["AFTER", (t) => t.after],
        ["CHANGE", (t) => t.change],
      ]),
    ].join("\n");
  });
}
