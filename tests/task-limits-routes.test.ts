import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { eq, sql } from "drizzle-orm";
import { parse } from "smol-toml";
import type { TaskLimitsReply } from "../src/contracts/task-limits.js";
import { tasks } from "../src/db/schema.js";
import { taskToml } from "../src/generation/task/render.js";
import { evaluationServer } from "./support/evaluation-fixture.js";
import { gzippedTar } from "./support/tar.js";

const url = "/api/orgs/avyay/repos/avyay/repo/task-limits";
const one = { runId: "run-one", taskId: "task-one" };
const toml = taskToml({
  taskId: "task-one",
  difficulty: "easy",
  repo: "avyay/repo",
  baseCommit: "a".repeat(40),
  sourcePr: 1,
});

async function server() {
  const site = await evaluationServer();
  await site.artifacts.put(
    "tasks/task.tar.gz",
    await gzippedTar({ "harbor-task/task.toml": toml }),
    "application/gzip",
  );
  const patch = (body: unknown, githubId = 1) =>
    site.request(url, { method: "PATCH", body: JSON.stringify(body) }, githubId);
  const read = async (query = "?task=run-one/task-one") =>
    ((await (await site.request(`${url}${query}`)).json()) as { tasks: TaskLimitsReply[] }).tasks;
  return { site, patch, read };
}

test("limits are edited in place: the task keeps its version and approval, and its task.toml says them", async () => {
  const { site, patch, read } = await server();
  try {
    expect((await (await site.request(`${url}?finished=true`)).json()).tasks).toContainEqual(one);
    const [before] = await site.tasks.listForRepo(site.repo.id);
    expect((await patch({ tasks: [one], limits: { testHosts: ["a.example.com"] } })).status).toBe(
      200,
    );
    const reply = await patch({
      tasks: [one, { runId: "run-one", taskId: "gone" }],
      limits: { memoryMb: 16_384, testHosts: ["https://Example.com/page", "example.com"] },
    });
    expect(await reply.json()).toEqual({
      tasks: [
        { ...one, changed: true },
        { runId: "run-one", taskId: "gone", error: "Task not found" },
      ],
    });
    const [after] = await site.tasks.listForRepo(site.repo.id);
    expect(after).toEqual({
      ...before,
      limits: { memoryMb: 16_384, testHosts: ["example.com"] },
    } as typeof after);

    // Twice: the second read uses the copy of task.toml the first one kept.
    for (let pass = 0; pass < 2; pass += 1) {
      const [task] = await read();
      if (!task || !("limits" in task)) throw new Error("Unreadable");
      expect(task.limits).toMatchObject({ cpus: 4, memoryMb: 16_384, testHosts: ["example.com"] });
      expect(parse(task.toml)).toMatchObject({
        environment: { memory_mb: 16_384 },
        verifier: { allowed_hosts: ["example.com"], environment: { memory_mb: 16_384 } },
      });
    }
  } finally {
    await site.close();
  }
});

test("bad edits, unfinished tasks and other people are refused", async () => {
  const { site, patch, read } = await server();
  try {
    for (const limits of [
      {},
      { cpus: 0 },
      { cpus: 1.5 },
      { memoryMb: 100 },
      { agentMinutes: 500 },
      { testHosts: ["localhost"] },
      { agentHosts: ["*.example.com"] },
      { agentHosts: ["10.0.0.1"] },
      { env: { A: "b" } },
    ])
      expect((await patch({ tasks: [one], limits })).status).toBe(400);
    expect((await patch({ tasks: [], limits: { cpus: 8 } })).status).toBe(400);
    expect((await patch({ tasks: [one], limits: { cpus: 8 } }, 2)).status).toBe(404);
    expect((await site.request(url)).status).toBe(400);
    await site.db
      .update(tasks)
      .set({ pipelineStatus: "in_progress" })
      .where(eq(tasks.runId, "run-one"));
    const refused = { ...one, error: "Only a finished task has limits" };
    expect((await (await patch({ tasks: [one], limits: { cpus: 8 } })).json()).tasks).toEqual([
      refused,
    ]);
    expect(await read()).toEqual([refused]);
  } finally {
    await site.close();
  }
});

test("the migration moves each repository's settings onto its tasks", async () => {
  const site = await evaluationServer();
  const { db } = site;
  try {
    await db.execute(
      sql`update repos set grading_hosts = ARRAY['example.com'] where id = ${site.repo.id}`,
    );
    await db.execute(sql`update repos set agent_minutes = 60 where id <> ${site.repo.id}`);
    const file = await readFile(
      new URL("../drizzle/0054_task_limits.sql", import.meta.url),
      "utf8",
    );
    for (const statement of file.split("--> statement-breakpoint").slice(1))
      await db.execute(sql.raw(statement));
    const rows = await db.select({ taskId: tasks.taskId, limits: tasks.limits }).from(tasks);
    expect(Object.fromEntries(rows.map(({ taskId, limits }) => [taskId, limits]))).toEqual({
      "task-one": { addedTestHosts: ["example.com"] },
      "task-other": { agentMinutes: 60 },
    });
  } finally {
    await site.close();
  }
});
