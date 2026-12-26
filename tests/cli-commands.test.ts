import { afterEach, expect, spyOn, test } from "bun:test";
import { cannedCli as cli } from "./support/cli-replies.js";

// A developer's own `sbench login` must not leak into these tests.
process.env.XDG_CONFIG_HOME = "/nonexistent/selfbench-test-config";
const environment = { ...process.env };
afterEach(() => {
  process.env = { ...environment };
});

const org = "/api/orgs/acme";
const repo = `${org}/repos/acme/app`;
const custom = `${org}/repos/evals/data-import-bugs`;
const replies = {
  [`GET ${org}/repos`]: {
    repos: [
      { kind: "github", fullName: "acme/app", private: true, docsDataset: "evals/docs-legacy" },
      {
        kind: "github",
        fullName: "acme/reviewer",
        private: true,
        prBenchmark: false,
        codeReview: true,
      },
      { kind: "github", fullName: "acme/docs-only", prBenchmark: false },
      { kind: "eval", fullName: "evals/docs-writing-practice", evalPurpose: "custom" },
      { kind: "eval", fullName: "evals/data-import-bugs" },
      { kind: "eval", fullName: "evals/docs-legacy" },
      { kind: "eval", fullName: "evals/docs-disconnected", evalPurpose: "documentation-review" },
    ],
  },
};

test("repo list (and repos) shows repositories and custom list shows custom benchmarks", async () => {
  const names = async (args: string[]) =>
    ((await cli([...args, "--org", "acme"], replies)).printed.repos as { fullName: string }[]).map(
      (entry) => entry.fullName,
    );
  expect(await names(["repo", "list"])).toEqual(["acme/app"]);
  expect(await names(["repos"])).toEqual(["acme/app"]);
  expect(await names(["review", "list"])).toEqual(["acme/reviewer"]);
  expect(await names(["custom", "list"])).toEqual([
    "evals/docs-writing-practice",
    "evals/data-import-bugs",
  ]);
  expect(await names(["docs", "list"])).toEqual(["acme/app"]);
});

test("feedback steers a task still generating, named by its page in the app", async () => {
  const task = `${custom}/tasks/r-1/t-1`;
  for (const page of [
    "https://app.selfbench.dev/custom/data-import-bugs/tasks/r-1/t-1",
    "https://app.selfbench.dev/repos/evals/data-import-bugs/tasks/r-1/t-1?tab=files",
  ]) {
    const { sent } = await cli(
      ["task", "feedback", page, "Keep", "the", "header.", "--org", "acme"],
      {
        [`GET ${task}`]: { task: { runId: "r-1", taskId: "t-1", pipelineStatus: "in_progress" } },
        [`POST ${task}/steering`]: { note: { id: "n-1" } },
      },
    );
    expect(sent.at(-1)).toEqual({
      method: "POST",
      path: `${task}/steering`,
      body: { feedback: "Keep the header." },
    });
  }
});

test("feedback revises a finished task from its latest audit and prints the revision's page", async () => {
  const task = `${repo}/tasks/r-1/t-1`;
  const { sent, printed } = await cli(
    [
      "task",
      "feedback",
      "acme/app",
      "r-1",
      "t-1",
      "Pin the version.",
      "--from-audit",
      "--org",
      "acme",
    ],
    {
      [`GET ${task}`]: { task: { runId: "r-1", taskId: "t-1", pipelineStatus: "accepted" } },
      [`GET ${repo}/evaluations/audit?runId=r-1&taskId=t-1`]: {
        audit: { verdict: "unfair", text: "The tests need Node 24." },
      },
      [`GET ${repo}/generation-options`]: { available: false },
      [`POST ${task}/feedback`]: { task: { runId: "r-2", taskId: "t-1", state: "in_progress" } },
    },
  );
  const revised = sent.find((request) => request.path === `${task}/feedback`);
  const feedback = (revised?.body as { feedback?: string } | undefined)?.feedback;
  expect(feedback).toStartWith("Pin the version.\n\n");
  expect(feedback).toContain("The tests need Node 24.");
  expect(printed.url).toBe("http://selfbench.test/repos/acme/app/tasks/r-2/t-1");
});

const limits = {
  cpus: 4,
  memoryMb: 8192,
  storageMb: 20_480,
  agentMinutes: 40,
  testMinutes: 30,
  agentHosts: [],
  testHosts: [],
};

test("task set says what will change, then changes only the tasks that differ", async () => {
  const said = spyOn(console, "error").mockImplementation(() => undefined);
  const read = `GET ${repo}/task-limits?task=r-1%2Ft-1&task=r-1%2Ft-2&task=r-1%2Ft-3`;
  const set = (more: string[] = []) =>
    cli(
      [
        "task",
        "set",
        "r-1/t-1",
        "r-1/t-2",
        "r-1/t-3",
        "--repo",
        "acme/app",
        "--org",
        "acme",
      ].concat(["--memory-gb", "16", "--test-hosts", "https://example.com/a", ...more]),
      {
        [read]: {
          tasks: [
            { runId: "r-1", taskId: "t-1", limits, toml: "" },
            {
              runId: "r-1",
              taskId: "t-2",
              limits: { ...limits, memoryMb: 16_384, testHosts: ["example.com"] },
              toml: "",
            },
            { runId: "r-1", taskId: "t-3", error: "Only a finished task has limits" },
          ],
        },
        [`PATCH ${repo}/task-limits`]: { tasks: [{ runId: "r-1", taskId: "t-1", changed: true }] },
      },
    );
  try {
    const { sent, printed } = await set();
    const told = said.mock.calls.flat().join("\n");
    expect(told).toContain("r-1/t-1  memory 8 GB → 16 GB; test hosts none → example.com");
    expect(told).toContain("r-1/t-3  can't change: Only a finished task has limits");
    expect(told).toContain("1 already has these limits.");
    expect(sent.at(-1)?.body).toEqual({
      tasks: [{ runId: "r-1", taskId: "t-1" }],
      limits: { memoryMb: 16_384, testHosts: ["example.com"] },
    });
    expect(printed.tasks).toEqual([{ runId: "r-1", taskId: "t-1", changed: true }]);
    expect((await set(["--dry-run"])).sent.map(({ method }) => method)).toEqual(["GET"]);
    await expect(set(["--cpus", "0"])).rejects.toThrow("--cpus takes a number from 1 to 64");
    await expect(set(["--agent-hosts", "localhost"])).rejects.toThrow("not a site: localhost");
  } finally {
    said.mockRestore();
  }
});

test("run fill-costs asks for one run's costs", async () => {
  const path = `${repo}/evaluations/e-1/costs`;
  const { sent } = await cli(["run", "fill-costs", "e-1", "--repo", "acme/app", "--org", "acme"], {
    [`POST ${path}`]: { filled: [0], skipped: [] },
  });
  expect(sent).toEqual([{ method: "POST", path, body: {} }]);
});
