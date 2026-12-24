import { afterEach, expect, test } from "bun:test";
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
      { kind: "github", fullName: "acme/app", private: true, agentMinutes: 30 },
      { kind: "eval", fullName: "evals/data-import-bugs", private: true, agentMinutes: 30 },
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
  expect(await names(["custom", "list"])).toEqual(["evals/data-import-bugs"]);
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

test("repo and custom update set and clear the sites tests may reach while graded", async () => {
  const update = (args: string[], path: string) =>
    cli([...args, "--org", "acme"], { [`PATCH ${path}`]: { repo: {} } });
  const set = await update(
    ["repo", "update", "acme/app", "--grading-hosts", "https://example.com/a, api.example.com"],
    repo,
  );
  expect(set.sent.at(-1)?.body).toEqual({ gradingHosts: ["example.com", "api.example.com"] });
  const cleared = await update(
    ["custom", "update", "data-import-bugs", "--grading-hosts", ""],
    custom,
  );
  expect(cleared.sent.at(-1)?.body).toEqual({ gradingHosts: [] });
  await expect(
    update(["repo", "update", "acme/app", "--grading-hosts", "localhost"], repo),
  ).rejects.toThrow("not a site: localhost");
});

test("run fill-costs asks for one run's costs", async () => {
  const path = `${repo}/evaluations/e-1/costs`;
  const { sent } = await cli(["run", "fill-costs", "e-1", "--repo", "acme/app", "--org", "acme"], {
    [`POST ${path}`]: { filled: [0], skipped: [] },
  });
  expect(sent).toEqual([{ method: "POST", path, body: {} }]);
});
