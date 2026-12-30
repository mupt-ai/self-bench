import { afterEach, expect, test } from "bun:test";
import { activityTable } from "../src/api/cli/activity.js";
import { helpText } from "../src/api/cli/help.js";
import { cannedCli } from "./support/cli-replies.js";

const environment = { ...process.env };
afterEach(() => {
  process.env = { ...environment };
});
const base = { name: "acme/app", createdAt: "2026-12-28T00:00:00Z" };
const jobs = [
  { ...base, id: "batch-123", kind: "generation", phase: "authoring" },
  {
    ...base,
    id: "123",
    kind: "task",
    stage: "verifying",
    runId: "single",
    taskId: "fix-cache",
    docs: false,
    revision: false,
  },
  {
    ...base,
    id: "abc",
    kind: "evaluation",
    state: "running",
    model: "Example",
    scope: "repo",
    done: 2,
    total: 5,
    active: 3,
  },
] as const;

test("activity uses the selected workspace and preserves partial snapshots in JSON", async () => {
  process.env.SELFBENCH_ORG = "default";
  const feed = { jobs, incomplete: true };
  const { printed, sent } = await cannedCli(["activity", "--org", "acme"], {
    "GET /api/orgs/acme/activity": feed,
  });
  expect(sent).toEqual([{ method: "GET", path: "/api/orgs/acme/activity" }]);
  expect(printed).toEqual(feed);
  expect(helpText(["activity"])).toContain("--watch");
});

test("the activity table shows mixed progress and distinguishes idle from incomplete", () => {
  const text = activityTable("acme", { jobs: [...jobs], incomplete: false });
  for (const part of [
    "3 jobs",
    "Batch Generation",
    "batch-123",
    "single/fix-cache",
    "verifying",
    "3 active · 2/5 done",
  ])
    expect(text).toContain(part);
  const blocked = activityTable("acme", {
    jobs: [{ ...jobs[2], state: "blocked", reason: "API key rejected", active: 0 }],
    incomplete: false,
  });
  expect(blocked).toContain("Example · API key rejected");
  expect(blocked).toContain("blocked · 2/5 done");
  expect(activityTable("acme", { jobs: [], incomplete: false })).toContain("No active jobs");
  expect(activityTable("acme", { jobs: [], incomplete: true })).not.toContain("No active jobs");
});
