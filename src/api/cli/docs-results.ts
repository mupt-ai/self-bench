import type { docsReport } from "../routes/docs-report.js";
import { requestJson } from "./api-client.js";
import type { Values } from "./args.js";
import { print, table } from "./output.js";

export async function docsResults(values: Values, target: string, batchId: string) {
  if (!/^[\w-]+$/.test(batchId)) throw new Error("Specify --batch ID.");
  const base = `${target}/evaluations`;
  const report = (await requestJson(`${base}/batches/${batchId}?docs=true`)) as unknown as Awaited<
    ReturnType<typeof docsReport>
  >;
  if (report.batchId !== batchId || !Array.isArray(report.tasks))
    throw new Error(
      "Expected a docs comparison for the requested batch. Check the SelfBench server version.",
    );
  const { paired, tasks } = report;
  print(values, report, () => {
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
