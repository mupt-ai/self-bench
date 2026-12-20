import { expect, test } from "bun:test";
import { type Plan, settings } from "../../../../src/api/docs-checks";
import { workflow } from "../../../../src/api/docs-workflow";
import { installGlobals } from "../../test-globals";
import { addDocsTask, runCheck } from "./check";

const plan: Plan = {
  org: "org",
  repo: "example/sdk",
  dataset: "evals/docs-123",
  paths: "README.md",
  tasks: [{ runId: "scenario", taskId: "send" }],
  model: { catalogId: "model", credentialId: "managed-model", harnesses: ["codex"] },
  generation: {
    authorModel: "model",
    verifierModel: "model",
    reasoning: "high",
    modelAccess: "managed",
    sandbox: "managed",
  },
};
function api(pr = false, conflict = false) {
  const calls: { url: string; body: unknown }[] = [];
  const restore = installGlobals({
    fetch: (async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, body });
      if (conflict && url.endsWith("/evals"))
        return Response.json({ error: "Already exists" }, { status: 409 });
      if (url.endsWith("/repos"))
        return Response.json({ repos: [{ kind: "eval", fullName: plan.dataset }] });
      if (url.endsWith("/docs-snapshots"))
        return Response.json({
          repo: "example/renamed",
          snapshots: (pr ? ["Before", "After"] : ["With Docs"]).map((name) => ({
            name,
            archive: "YQ==",
          })),
        });
      if (url.endsWith("/environments"))
        return Response.json(body ? { environment: { id: calls.length } } : { environments: [] });
      if (url.includes("/environments/"))
        return Response.json({ tasks: [{ task: plan.tasks[0], state: "accepted" }] });
      return Response.json({ id: body.id, task: plan.tasks[0] });
    }) as unknown as typeof fetch,
  });
  return { calls, restore };
}

test("create a consumer scenario with docs as author reference, not a task from a PR", async () => {
  const { calls, restore } = api();
  try {
    await addDocsTask(plan, false, "Send a message", new AbortController().signal);
    expect(calls.map((c) => c.url)).toEqual([
      "/api/orgs/org/repos/example/sdk/docs-snapshots",
      "/api/orgs/org/evals",
      "/api/orgs/org/repos/evals/docs-123/tasks/from-scenario",
    ]);
    expect(calls[2]?.body).toMatchObject({
      scenario: expect.stringContaining("independent consumer project"),
      attachments: [{ name: "docs.tar.gz", content: "YQ==" }],
    });
  } finally {
    restore();
  }
});
test("a concurrent creator can win the dataset race after a source rename", async () => {
  const { calls, restore } = api(false, true);
  try {
    await addDocsTask(plan, false, "Send", new AbortController().signal);
    expect(calls.at(-1)?.url).toEndWith("/evals/docs-123/tasks/from-scenario");
    expect(calls.at(-1)?.body).toMatchObject({
      scenario: expect.stringContaining("example/renamed"),
    });
  } finally {
    restore();
  }
});
for (const pr of [undefined, 17])
  test(`manual comparison ${pr ? "before and after" : "with and without docs"}`, async () => {
    const { calls, restore } = api(!!pr);
    try {
      await runCheck(plan, pr, new AbortController().signal, () => {});
      expect(calls.at(-1)?.url).toBe("/api/orgs/org/repos/evals/docs-123/evaluations/batches");
      expect(calls.at(-1)?.body).toMatchObject({
        baseline: !pr,
        tasks: plan.tasks,
        environments: pr ? [3, 6] : [3],
      });
    } finally {
      restore();
    }
  });
test("closing during docs load prevents generation and submission", async () => {
  const { calls, restore } = api();
  try {
    const controller = new AbortController();
    const pending = addDocsTask(plan, false, "Send", controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(calls).toHaveLength(1);
  } finally {
    restore();
  }
});
test("only the optional workflow uses the runner and pins explicit scenario tasks", () => {
  expect(() => settings({ ...plan, tasks: [] })).toThrow("Approve");
  const yaml = workflow(plan, "https://selfbench.example");
  expect(yaml).toMatch(/uses: mupt-ai\/dari-docs@[a-f0-9]{40}/);
  const encoded = yaml.match(/run: echo '([^']+)'/)?.[1] ?? "";
  expect(JSON.parse(atob(encoded))).toMatchObject({
    repo: plan.repo,
    benchmark: "docs-123",
    tasks: ["scenario/send"],
    docs: ["README.md"],
  });
});
