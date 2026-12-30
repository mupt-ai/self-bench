import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import type { RunningJob } from "../../../src/contracts/activity";
import { RunningNow } from "./RunningNowPage";

function render(jobs: RunningJob[] | "error" | undefined, incomplete = false, path = "/running") {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[path]}>
      <RunningNow activity={Array.isArray(jobs) ? { jobs, incomplete } : jobs} />
    </MemoryRouter>,
  );
}
const job = { id: "run-id", name: "org/repo", createdAt: "2026-12-28T00:00:00Z" };
const evaluation = {
  ...job,
  kind: "evaluation",
  state: "running",
  model: "Example Model",
  scope: "repo",
  active: 2,
  done: 3,
  total: 8,
} as const;

test("Running Now links to each live job and shows trial counts and generation phases", () => {
  const html = render([
    evaluation,
    { ...job, id: "batch-123", kind: "generation", phase: "authoring" },
    { ...job, kind: "review" },
  ]);
  expect(html).toContain('href="/repos/org/repo/results?run=run-id"');
  expect(html).toContain("Example Model");
  expect(html).toContain("3/8 done");
  expect(html).toContain('href="/repos/org/repo/batches/batch-123"');
  expect(html).toContain("Generating Tasks");
  expect(html).toContain("Batch 123");
  expect(html).toContain('href="/code-review/org/repo/run"');
  expect(html).toContain("3 jobs · 2 active trials");
});

test("a run that is starting or blocked says so, and a blocked one says why", () => {
  const html = render([
    { ...evaluation, id: "new", state: "starting", active: 0, done: 0 },
    { ...evaluation, state: "blocked", reason: "API key rejected", active: 0, done: 1 },
  ]);
  expect(html).toContain("Starting");
  expect(html).toContain("Blocked");
  expect(html).toContain("API key rejected");
  expect(html).toContain("2 jobs · 1 blocked");
  expect(html).not.toContain("0 active");
});

test("evaluation links follow the scope and reveal the exact run", () => {
  for (const [entry, base] of [
    [{ ...evaluation, scope: "public" }, "/public/org/repo"],
    [{ ...evaluation, scope: "docs" }, "/docs-checks/org/repo"],
    [{ ...evaluation, scope: "group", slug: "team" }, "/groups/team"],
    [{ ...evaluation, name: "evals/custom-set" }, "/custom/custom-set"],
  ] as const)
    expect(render([entry])).toContain(`href="${base}/results?run=run-id"`);
});

test("loading and failed requests are not reported as idle", () => {
  expect(render(undefined)).toContain("Checking activity…");
  expect(render("error")).toContain("Couldn’t load activity.");
  const idle = render([]);
  expect(idle).toContain("No Active Jobs");
  expect(idle).toContain('href="/repos"');
  expect(idle).toContain('href="/public"');
});

test("partial activity keeps verified runs and never claims the workspace is idle", () => {
  const html = render([evaluation], true);
  expect(html).toContain("Example Model");
  expect(html).toContain("Some background jobs couldn’t be checked.");
  expect(render([], true)).not.toContain("No Active Jobs");
});

test("mixed work is filterable and links to the task, docs batch, and results", () => {
  const html = render([
    {
      ...job,
      kind: "task",
      runId: "single",
      taskId: "fix-index",
      stage: "verifying",
      docs: false,
      revision: false,
    },
    { ...job, kind: "suggestions", jobId: "ideas" },
    { ...job, kind: "regrade", scope: "repo", runId: "abc" },
  ]);
  expect(html).toContain("Filter by Job Type");
  expect(html).toContain("Task Generation");
  expect(html).toContain("Verifying");
  expect(html).toContain('href="/repos/org/repo/tasks/single/fix-index"');
  expect(html).toContain('href="/docs-checks/org/repo/batches/ideas"');
  expect(html).toContain('href="/repos/org/repo/results?run=abc"');
  expect(html).not.toContain("0 active trials");
});

test("the Generation tab includes standalone tasks and batches without unrelated runs", () => {
  const html = render(
    [
      evaluation,
      { ...job, id: "batch-abc", kind: "generation", phase: "discovering" },
      {
        ...job,
        kind: "task",
        runId: "single",
        taskId: "fix-cache",
        stage: "authoring",
        docs: false,
        revision: false,
      },
    ],
    false,
    "/running?view=generation",
  );
  expect(html).toContain('aria-current="page"');
  expect(html).toContain('href="/running?view=evaluation"');
  expect(html).toContain('aria-label="Running Jobs"');
  expect(html).toContain("Task Generation");
  expect(html).toContain("Batch Generation");
  expect(html).not.toContain("Example Model");
});
