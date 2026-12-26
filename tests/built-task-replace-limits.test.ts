import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { runMinutes } from "../src/contracts/task-limits.js";
import { repositoryTasks } from "../src/evaluation/frozen-tasks.js";
import { unpackTrialTask } from "../src/evaluation/task-bundle.js";
import { taskToml } from "../src/generation/task/render.js";
import { evaluationServer } from "./support/evaluation-fixture.js";
import { gzippedTar, taskBundle } from "./support/tar.js";
import { seedTasks } from "./support/task-rows.js";

const OLD = "runs/run-old/verify/candidate/harbor-task.tar.gz";

test("an upload runs with the times its task.toml states", async () => {
  const f = await evaluationServer();
  const root = await mkdtemp(join(tmpdir(), "replaced-"));
  try {
    await f.artifacts.put(OLD, await taskBundle("fix-rows"), "application/gzip");
    await seedTasks(f.db, [
      {
        repoId: f.repo.id,
        runId: "run-old",
        candidateId: "candidate",
        taskId: "fix-rows",
        sourcePr: 7,
        pipelineStatus: "accepted",
        bundleKey: OLD,
      },
    ]);
    const old = await f.tasks.find(f.repo.id, "run-old", "fix-rows");
    if (!old) throw new Error("No task");
    await f.tasks.review(old.id, { decision: "approve", note: "", userId: f.user.id });

    const toml = taskToml({
      taskId: "fix-rows",
      difficulty: "medium",
      repo: "avyay/repo",
      baseCommit: "a".repeat(40),
      sourcePr: 7,
    })
      .replace(/(\[agent\][^[]*?\ntimeout_sec = ).+/, (_, before) => `${before}2461`)
      .replace(/(\[verifier\][^[]*?\ntimeout_sec = ).+/, (_, before) => `${before}91`);
    const file = await gzippedTar({
      "task.toml": toml,
      "instruction.md": "Keep every row.\n",
      "environment/Dockerfile": "FROM ubuntu:24.04\n",
      "tests/Dockerfile": "FROM ubuntu:24.04\n",
      "tests/test.sh|755": "#!/bin/bash\nexit 0\n",
    });
    const done = await f.request("/api/orgs/avyay/repos/avyay/repo/tasks/run-old/fix-rows", {
      method: "PUT",
      headers: { "content-type": "application/gzip" },
      body: new Uint8Array(file),
    });
    expect(done.status).toBe(200);
    const { task } = await done.json();
    const [selected] = await repositoryTasks(f.tasks, f.repo.id, [task]);
    if (!selected) throw new Error("Replacement is not runnable");
    // Trials are bounded in whole minutes, never under what the task may take.
    expect(runMinutes([selected])).toEqual({ agentMinutes: 42, testMinutes: 2 });
    const directory = await unpackTrialTask(f.artifacts, { sandbox: "docker" }, selected, root, {});
    expect(parse(await readFile(join(directory, "task.toml"), "utf8"))).toMatchObject({
      agent: { timeout_sec: 2461 },
      verifier: { timeout_sec: 91 },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
    await f.close();
  }
});
