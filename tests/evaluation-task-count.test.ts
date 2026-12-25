import { expect, test } from "bun:test";
import { evaluationServer } from "./support/evaluation-fixture.js";
import { memoryVault } from "./support/evaluation-vault.js";
import { seedTasks } from "./support/task-rows.js";
import { testKey } from "./support/test-key.js";

test("batches accept eleven scoped approved tasks without truncation", async () => {
  const fixture = await evaluationServer(memoryVault());
  const post = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });
  try {
    const tasks = Array.from({ length: 11 }, (_, index) => ({
      runId: "large",
      taskId: `task-${index}`,
    }));
    await seedTasks(
      fixture.db,
      tasks.map((task) => ({
        ...task,
        repoId: fixture.repo.id,
        candidateId: task.taskId,
        pipelineStatus: "accepted" as const,
        stage: "accepted",
        difficulty: "easy" as const,
        bundleKey: `tasks/${task.taskId}.tar.gz`,
      })),
    );
    for (const task of tasks) {
      const row = await fixture.tasks.find(fixture.repo.id, task.runId, task.taskId);
      if (!row) throw new Error("Missing isolated task");
      await fixture.tasks.review(row.id, { decision: "approve", note: "Mock approval", userId: 1 });
    }
    const credential = async (kind: string) => {
      const response = await fixture.request(
        "/api/orgs/avyay/credentials",
        post({ name: kind, kind, value: testKey(kind) }),
      );
      expect(response.status).toBe(201);
      return (await response.json()).id as string;
    };
    const modelKey = await credential("openai");
    const sandboxKey = await credential("e2b");
    const path = `${fixture.base}/batches`;
    const body = {
      models: [{ catalogId: "gpt-6-sol", credentialId: modelKey, harnesses: ["codex"] }],
      sandbox: "e2b",
      sandboxCredentialId: sandboxKey,
    };
    const selection = { ...body, id: crypto.randomUUID(), tasks };
    const before = fixture.starts.length;
    expect((await fixture.request(path, post(selection), 2)).status).toBe(404);
    for (const invalid of [[], [...tasks, { runId: "run-other", taskId: "task-other" }]]) {
      expect(
        (
          await fixture.request(
            path,
            post({ ...selection, id: crypto.randomUUID(), tasks: invalid }),
          )
        ).status,
      ).toBe(400);
    }
    expect(fixture.starts).toHaveLength(before);
    expect((await fixture.request(path, post(selection))).status).toBe(202);
    expect(fixture.starts).toHaveLength(before + 1);
    expect(fixture.starts.at(-1)?.tasks).toEqual(
      // Every generated task asks for the same resources (render.ts's TASK_LIMITS).
      tasks.map((task) => ({
        ...task,
        bundleKey: `tasks/${task.taskId}.tar.gz`,
        resources: { cpus: 4, memoryMb: 8192, storageMb: 20480 },
        limits: {},
      })),
    );
    const task = tasks[0];
    if (!task) throw new Error("Missing task");
    const row = await fixture.tasks.find(fixture.repo.id, task.runId, task.taskId);
    if (!row) throw new Error("Missing task row");
    await fixture.tasks.review(row.id, { decision: "reject", note: "Mock rejection", userId: 1 });
    const count = fixture.starts.length;
    expect(
      (await fixture.request(path, post({ ...body, id: crypto.randomUUID(), tasks }))).status,
    ).toBe(400);
    expect(fixture.starts).toHaveLength(count);
  } finally {
    await fixture.close();
  }
});
