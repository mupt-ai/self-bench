import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type E2B, RateLimitError } from "e2b";
import { createE2BTaskEnvDriver } from "../../src/harbor/sandboxes/index.js";
import { templateLease } from "../../src/sandbox/capacity.js";
import { SandboxCapacityError } from "../../src/sandbox/contracts.js";
import { MemoryRecords } from "../support/evaluation-vault.js";

test("E2B rebuilds a template whose first build failed, and nothing else", async () => {
  const root = await mkdtemp(join(tmpdir(), "sb-template-"));
  try {
    await writeFile(join(root, "Dockerfile"), "FROM scratch\n");
    let builds = 0;
    let ready = false;
    let refusal = "tag 'default' does not exist for template";
    const client = {
      Template: Object.assign(() => ({ fromDockerfile: () => ({}) }), {
        exists: async () => true,
        build: async () => {
          builds++;
          await Bun.sleep(30);
          ready = true;
        },
      }),
      Sandbox: {
        create: async (name: string) => {
          if (!ready) throw new Error(`404: ${refusal} '${name}'`);
          return {};
        },
      },
    } as unknown as E2B;
    const driver = createE2BTaskEnvDriver({
      clientFactory: () => client,
      lease: templateLease(new MemoryRecords(), 1, "key"),
    });
    const start = () =>
      driver.start({
        source: { contextDir: root, taskName: "t", resources: {}, buildTimeoutSec: 60 },
        network: { mode: "public" },
        env: {},
      });
    await start();
    await start();
    expect(builds).toBe(1);
    ready = false;
    refusal = "sandbox quota exceeded for";
    await expect(start()).rejects.toThrow("sandbox quota exceeded");
    expect(builds).toBe(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("E2B sandbox throttling returns capacity without waiting or rebuilding", async () => {
  const driver = createE2BTaskEnvDriver({
    clientFactory: () =>
      ({
        Template: { exists: async () => true },
        Sandbox: {
          create: async () => {
            throw new RateLimitError("busy");
          },
        },
      }) as unknown as E2B,
  });
  await expect(
    driver.start({
      source: {
        dockerImage: "ubuntu:24.04",
        contextDir: "/tmp",
        taskName: "t",
        resources: {},
        buildTimeoutSec: 60,
      },
      network: { mode: "public" },
      env: {},
    }),
  ).rejects.toBeInstanceOf(SandboxCapacityError);
});
