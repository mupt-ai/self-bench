import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { E2B } from "e2b";
import { createE2BTaskEnvDriver } from "../../src/sandbox/task-env/index.js";

const never = () => new Promise<never>(() => {});
const realTimeout = AbortSignal.timeout.bind(AbortSignal);
afterEach(() => mock.restore());

/** Makes the time limits in `skipped` (or all of them) pass at once, and returns those set. */
function skipTime(...skipped: number[]): number[] {
  const limits: number[] = [];
  spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    limits.push(ms);
    return realTimeout(skipped.length === 0 || skipped.includes(ms) ? 1 : ms);
  });
  return limits;
}

/** A sandbox that starts commands, then never reports on them, and never finishes a file read. */
async function hungSandbox(wait: () => Promise<unknown> = never) {
  const client = {
    Template: Object.assign(() => ({}), { exists: async () => true }),
    Sandbox: {
      create: async () => ({
        commands: { run: async () => ({ pid: 1, wait }) },
        files: { read: never },
      }),
    },
  } as unknown as E2B;
  return createE2BTaskEnvDriver({ clientFactory: () => client }).start({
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
}

test("a command ends soon after its limit when the E2B sandbox stops answering", async () => {
  const env = await hungSandbox();
  const limits = skipTime();
  await expect(env.exec("agent", { timeoutMs: 60_000 })).rejects.toThrow(/timed out/i);
  await expect(env.exec("cleanup")).rejects.toThrow(/timed out/i);
  expect(limits).toEqual([90_000, 600_000]);
});

test("a download ends when the E2B sandbox never sends the file", async () => {
  const env = await hungSandbox(async () => ({ stdout: "", stderr: "", exitCode: 0 }));
  const localDir = await mkdtemp(join(tmpdir(), "hung-"));
  skipTime(300_000);
  try {
    await expect(env.downloadDir("/logs/agent", localDir)).rejects.toThrow(/timed out/i);
  } finally {
    await rm(localDir, { recursive: true, force: true });
  }
});
