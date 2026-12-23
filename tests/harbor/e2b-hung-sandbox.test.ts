import { expect, test } from "bun:test";
import type { E2B } from "e2b";
import { createE2BTaskEnvDriver } from "../../src/sandbox/task-env/index.js";

test("every E2B command has a time limit, so a sandbox that hangs can't hold its trial", async () => {
  const limits: unknown[] = [];
  const run = async (_command: string, options: { timeoutMs?: number }) => {
    limits.push(options.timeoutMs);
    return { pid: 1, wait: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
  };
  const client = {
    Template: Object.assign(() => ({}), { exists: async () => true }),
    Sandbox: { create: async () => ({ commands: { run } }) },
  } as unknown as E2B;
  const env = await createE2BTaskEnvDriver({ clientFactory: () => client }).start({
    source: {
      dockerImage: "ubuntu:24.04",
      contextDir: "/tmp",
      taskName: "t",
      resources: {},
      buildTimeoutSec: 60,
    },
    network: { mode: "public" },
    env: {},
  });
  await env.exec("solve", { timeoutMs: 2_400_000 });
  await env.exec("clean up");
  expect(limits).toEqual([2_400_000, 600_000]);
});
