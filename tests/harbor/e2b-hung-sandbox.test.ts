import { expect, test } from "bun:test";
import { type CommandHandle, type E2B, FileNotFoundError, Sandbox } from "e2b";
import { createE2BTaskEnvDriver } from "../../src/harbor/sandboxes/index.js";

const source = {
  dockerImage: "ubuntu:24.04",
  contextDir: "/tmp",
  taskName: "t",
  resources: {},
  buildTimeoutSec: 60,
};

test("an E2B read says a file is missing only when E2B does", async () => {
  let failure: Error = new FileNotFoundError("no such file");
  const read = async () => {
    throw failure;
  };
  const run = async () => ({
    pid: 1,
    wait: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
  });
  const client = {
    Template: Object.assign(() => ({}), { exists: async () => true }),
    Sandbox: { create: async () => ({ commands: { run }, files: { read } }) },
  } as unknown as E2B;
  const env = await createE2BTaskEnvDriver({ clientFactory: () => client }).start({
    source,
    network: { mode: "public" },
    env: {},
  });
  expect(await env.readFile("/opt/selfbench/agent.patch")).toBeUndefined();
  failure = new TypeError("fetch failed");
  await expect(env.readFile("/opt/selfbench/agent.patch")).rejects.toThrow("fetch failed");
});

test("every E2B command has a time limit, so a sandbox that hangs can't hold its trial", async () => {
  const limits: unknown[] = [];
  const commands: string[] = [];
  const run = async (command: string, options: { timeoutMs?: number }) => {
    commands.push(command);
    limits.push(options.timeoutMs);
    return { pid: 1, wait: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
  };
  const client = {
    Template: Object.assign(() => ({}), { exists: async () => true }),
    Sandbox: { create: async () => ({ commands: { run } }) },
  } as unknown as E2B;
  const env = await createE2BTaskEnvDriver({ clientFactory: () => client }).start({
    source,
    network: { mode: "public" },
    env: {},
  });
  // The first command stops the servers systemd started from the image.
  expect(commands[0]).toContain("systemctl stop");
  await env.exec("solve", { timeoutMs: 2_400_000 });
  await env.exec("clean up");
  expect(limits).toEqual([600_000, 2_400_000, 600_000]);
});

test("a chatty E2B command keeps only the end of its output, in the SDK's handle too", async () => {
  const chunk = new TextEncoder().encode("x".repeat(1024 * 1024));
  const data = (value: Uint8Array) => ({
    event: { event: { case: "data", value: { output: { case: "stdout", value } } } },
  });
  async function* events() {
    yield { event: { event: { case: "start", value: { pid: 1 } } } };
    for (let i = 0; i < 8; i++) yield data(chunk);
    yield data(new TextEncoder().encode("the end"));
    yield { event: { event: { case: "end", value: { exitCode: 0 } } } };
  }
  // The SDK's own commands and handle, which keeps everything a command prints. Only its
  // transport is stubbed.
  const Box = Sandbox as unknown as new (options: object) => Sandbox;
  const { commands } = new Box({ sandboxId: "sbx", envdVersion: "0.4.0", apiKey: "e2b_0" });
  Object.assign(commands, { rpc: { start: () => events() } });
  const handles: CommandHandle[] = [];
  const run = async (command: string, options: { background: true }) => {
    const handle = await commands.run(command, options);
    handles.push(handle);
    return handle;
  };
  const client = {
    Template: Object.assign(() => ({}), { exists: async () => true }),
    Sandbox: { create: async () => ({ commands: { run } }) },
  } as unknown as E2B;
  const env = await createE2BTaskEnvDriver({ clientFactory: () => client }).start({
    source,
    network: { mode: "public" },
    env: {},
  });
  let streamed = 0;
  const result = await env.exec("solve", {
    onOutput: (_stream, text) => (streamed += text.length),
  });
  expect(streamed).toBe(8 * chunk.length + 7);
  expect(result.stdout.length).toBeLessThan(2 * chunk.length + 100);
  expect(result.stdout).toStartWith("[selfbench: earlier output truncated]");
  expect(result.stdout).toEndWith("the end");
  expect(handles.at(-1)?.stdout.length).toBeLessThanOrEqual(chunk.length);
});
