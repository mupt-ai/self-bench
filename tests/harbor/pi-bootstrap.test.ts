import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { preparePi } from "../../src/harnesses/native/agents/pi-bootstrap.js";
import { dispatchAgent } from "../../src/harnesses/native/regrade-prepare.js";
import type { ParsedTask } from "../../src/harnesses/native/task-config.js";
import { createFakeTaskEnv } from "../support/fake-task-env.js";

async function fakeEnvironment(behavior?: Parameters<typeof createFakeTaskEnv>[0]) {
  const fake = createFakeTaskEnv(behavior);
  const env = await fake.factory("modal").start({
    source: {
      contextDir: tmpdir(),
      taskName: "pi-bootstrap",
      resources: {},
      buildTimeoutSec: 60,
    },
    network: { mode: "public" },
    env: {},
  });
  return { fake, env };
}

test("Pi preparation rejects a non-registry version before touching the task", async () => {
  const { env } = await fakeEnvironment();
  await expect(
    preparePi({
      env: {
        ...env,
        exec: async () => {
          throw new Error("unexpected sandbox command");
        },
      },
      instruction: "hello",
      kwargs: { version: "file:/tmp/not-pi" },
      skills: [],
      processEnv: {},
      timeoutMs: 1000,
    }),
  ).rejects.toThrow("Pi version must be a package version or registry tag");
});

test("Pi installs system-wide as root, verifies as agentUser, and restricts network after", async () => {
  const { fake, env } = await fakeEnvironment();
  const events: string[] = [];
  const entry = await preparePi({
    env: {
      ...env,
      exec: async (command, options) => {
        if (command.includes("npm install -g --no-offline")) events.push("install");
        if (command.includes("pi --version")) events.push("verify");
        return env.exec(command, options);
      },
    },
    instruction: "hello",
    kwargs: {},
    skills: [],
    processEnv: {},
    agentUser: "agent",
    timeoutMs: 1000,
    restrictNetwork: async () => {
      events.push("restrict");
    },
  });
  expect(entry).toBe("pi");
  expect(events).toEqual(["install", "verify", "restrict"]);
  const installExec = fake.starts[0]?.execs.find((e) =>
    e.command.includes("npm install -g --no-offline '@earendil-works/pi-coding-agent@latest'"),
  );
  expect(installExec?.options.user).toBe("root");
  expect(installExec?.command).toContain('NVM_DIR="/usr/local/nvm"');
  expect(installExec?.command).toContain("/usr/local/bin/$bin");
  const verifyExec = fake.starts[0]?.execs.find((e) => e.command.includes("pi --version"));
  expect(verifyExec?.options.user).toBe("agent");
});

test("Pi maps legacy <0.74 versions to @mariozechner/pi-coding-agent", async () => {
  const { fake, env } = await fakeEnvironment();
  await preparePi({
    env,
    instruction: "hello",
    kwargs: { version: "0.73.2" },
    skills: [],
    processEnv: {},
    timeoutMs: 1000,
  });
  const commands = fake.starts[0]?.execs.map((e) => e.command) ?? [];
  expect(
    commands.some((c) =>
      c.includes("npm install -g --no-offline '@mariozechner/pi-coding-agent@0.73.2'"),
    ),
  ).toBe(true);
});

test("a registry ETIMEDOUT during sandbox Pi install retries locally instead of replacing the sandbox", async () => {
  const { env } = await fakeEnvironment({
    onExec(command) {
      if (command.includes("npm install -g --no-offline")) {
        return { exitCode: 1, stdout: "", stderr: "npm error code ETIMEDOUT" };
      }
      return undefined;
    },
  });
  const cancel = new AbortController();
  const logs: string[] = [];
  let replaced = false;
  await expect(
    dispatchAgent(
      "pi",
      {
        env,
        instruction: "hello",
        model: "openai/test",
        kwargs: {},
        skills: [],
        processEnv: {},
        timeoutMs: 1000,
        signal: cancel.signal,
        onLog(line) {
          logs.push(line);
          if (line.includes("Agent install attempt 1 failed")) cancel.abort();
        },
      },
      { mcpServers: [] } as unknown as ParsedTask,
      async () => {
        replaced = true;
        return env;
      },
    ),
  ).rejects.toThrow();
  expect(replaced).toBe(false);
  expect(
    logs.some(
      (line) => line.includes("Agent install attempt 1 failed") && line.includes("ETIMEDOUT"),
    ),
  ).toBe(true);
});
