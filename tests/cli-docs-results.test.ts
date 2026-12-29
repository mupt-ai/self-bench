import { afterEach, expect, test } from "bun:test";
import { docsReport } from "../src/api/routes/docs-report.js";
import { cannedCli } from "./support/cli-replies.js";

const env = { ...process.env };
afterEach(() => {
  process.env = { ...env };
});

const repos = "/api/orgs/team/repos";
const dataset = "evals/docs-123";
const base = `${repos}/${dataset}/evaluations`;
const args = ["docs", "results", "--repo", "acme/sdk", "--org", "team", "--batch", "batch"];
const run = { model: "model", harnesses: ["pi"], status: "completed" };
const before = { ...run, id: "left", condition: "PR 42 Before abcdef1234" };
const after = { ...run, id: "right", condition: "PR 42 After 0123456789" };
const trial = (taskId: string, reward: number, runId = "source") => ({
  taskId,
  runId,
  harness: "pi",
  status: "completed",
  rewards: { reward },
  modelVerified: true,
  apiCostUsd: 0,
});
const fixture = {
  [`GET ${repos}`]: {
    repos: [
      { kind: "github", fullName: "acme/sdk", docsDataset: dataset },
      { kind: "eval", fullName: dataset },
    ],
  },
  [`GET ${base}/batches/batch`]: { id: "batch", runs: [after, before] },
  [`GET ${base}/left`]: {
    id: "left",
    batchId: "batch",
    trials: [
      trial("same", 0),
      trial("same", 1, "other"),
      trial("tie", 0),
      trial("broken", 1),
      trial("absent", 1),
      trial("waiting", 1),
    ],
  },
  [`GET ${base}/right`]: {
    id: "right",
    batchId: "batch",
    trials: [
      trial("same", 0, "other"),
      trial("same", 1),
      trial("tie", 0),
      { ...trial("broken", 0), status: "failed", error: "Sandbox failed" },
      { ...trial("waiting", 0), status: "running" },
      trial("new", 1),
    ],
  },
};

async function compare(replies: Record<string, unknown>) {
  const report = await docsReport(
    replies[`GET ${base}/batches/batch`] as Parameters<typeof docsReport>[0],
    async (id) =>
      replies[`GET ${base}/${id}`] as Awaited<ReturnType<Parameters<typeof docsReport>[1]>>,
  );
  return cannedCli(args, {
    [`GET ${repos}`]: fixture[`GET ${repos}`],
    [`GET ${base}/batches/batch?docs=true`]: report,
  });
}

test("docs results pairs only trials from the requested batch by both task IDs", async () => {
  const { sent, printed } = await compare(fixture);
  expect(sent.map(({ path }) => path)).toEqual([repos, `${base}/batches/batch?docs=true`]);
  expect(printed).toMatchObject({
    batchId: "batch",
    paired: 3,
    before: { id: "left", passed: 1 },
    after: { id: "right", passed: 1 },
    counts: { improved: 1, regressed: 1, unchanged: 1, inconclusive: 4 },
  });
  expect(printed.tasks).toEqual([
    { runId: "source", taskId: "same", before: "failed", after: "passed", change: "improved" },
    { runId: "other", taskId: "same", before: "passed", after: "failed", change: "regressed" },
    { runId: "source", taskId: "tie", before: "failed", after: "failed", change: "unchanged" },
    { runId: "source", taskId: "broken", before: "passed", after: "error", change: "inconclusive" },
    {
      runId: "source",
      taskId: "absent",
      before: "passed",
      after: "missing",
      change: "inconclusive",
    },
    {
      runId: "source",
      taskId: "waiting",
      before: "passed",
      after: "running",
      change: "inconclusive",
    },
    { runId: "source", taskId: "new", before: "missing", after: "passed", change: "inconclusive" },
  ]);
});

test("docs results leaves an unsubmitted docs side missing instead of borrowing another run", async () => {
  const { printed } = await compare({
    ...fixture,
    [`GET ${base}/batches/batch`]: {
      id: "batch",
      runs: [
        { ...run, id: "left" },
        { ...run, id: "right", condition: "With Docs abcdef1234", status: "pending" },
      ],
    },
  });
  expect(printed).toMatchObject({
    paired: 0,
    before: { passed: 0 },
    after: { passed: 0 },
    counts: { inconclusive: 6 },
  });
});

test("docs results rejects a run belonging to another batch", async () => {
  await expect(
    compare({
      ...fixture,
      [`GET ${base}/right`]: { id: "right", batchId: "another", trials: [] },
    }),
  ).rejects.toThrow("does not match batch");
});
