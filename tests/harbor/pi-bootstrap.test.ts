import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { preparePi } from "../../src/harnesses/native/agents/pi-bootstrap.js";
import { createFakeTaskEnv } from "../support/fake-task-env.js";

async function fakeEnvironment() {
  const fake = createFakeTaskEnv();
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

test("Pi installs inside the sandbox with npm --no-offline, symlinks for agentUser, and restricts network after", async () => {
  const { fake, env } = await fakeEnvironment();
  const events: string[] = [];
  const entry = await preparePi({
    env: {
      ...env,
      exec: async (command, options) => {
        if (command.includes("npm install -g --no-offline")) events.push("install");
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
  expect(events).toEqual(["install", "restrict"]);
  const commands = fake.starts[0]?.execs.map((e) => e.command) ?? [];
  expect(
    commands.some((c) =>
      c.includes("npm install -g --no-offline '@earendil-works/pi-coding-agent@latest'"),
    ),
  ).toBe(true);
  expect(
    commands.some((c) => c.includes("-v u='agent'") && c.includes("/usr/local/bin/$bin")),
  ).toBe(true);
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
