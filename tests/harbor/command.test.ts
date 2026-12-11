import { expect, test } from "bun:test";
import { HARBOR_ENVIRONMENTS } from "../../src/contracts/config/providers.js";
import {
  harborProcessEnvironment,
  harborRunArguments,
} from "../../src/harnesses/harbor/command.js";

test("all Harbor providers share invocation policy without acquiring solver retry semantics in gates", () => {
  for (const environment of HARBOR_ENVIRONMENTS) {
    for (const agent of ["nop", "oracle"] as const) {
      const args = harborRunArguments({
        taskPath: "/task with spaces",
        jobsPath: "/jobs",
        jobName: "gate",
        environment,
        agent,
        quiet: true,
      });
      // Modal and E2B run through SelfBench's subclasses of Harbor's environments.
      expect(args[args.indexOf("--env") + 1]).toBe(
        {
          modal: "selfbench_environments:SelfBenchModalEnvironment",
          e2b: "selfbench_environments:SelfBenchE2BEnvironment",
          daytona: "selfbench_environments:SelfBenchDaytonaEnvironment",
          vercel: "selfbench_environments:SelfBenchVercelEnvironment",
        }[environment as string] ?? environment,
      );
      expect(args[args.indexOf("--path") + 1]).toBe("/task with spaces");
      expect(args).not.toContain("--model");
      expect(args[args.indexOf("--max-retries") + 1]).toBe("0");
      expect(args).toContain("--quiet");
      expect(args).toContain("--delete");
    }
  }
});

test("solver policy forbids implicit repeat spend and keeps agent options as argv", () => {
  const args = harborRunArguments({
    taskPath: "/task",
    jobsPath: "/jobs",
    jobName: "solver",
    environment: "docker",
    agent: "codex",
    solver: { model: "model; not a shell", agentArguments: ["--ak", "reasoning_effort=high"] },
  });
  expect(args[args.indexOf("--model") + 1]).toBe("model; not a shell");
  expect(args[args.indexOf("--max-retries") + 1]).toBe("0");
  expect(args[args.indexOf("--n-attempts") + 1]).toBe("1");
  expect(args.slice(-2)).toEqual(["--ak", "reasoning_effort=high"]);
  expect(args).not.toContain("--quiet");
});

test("process setup does not mutate or reinterpret already isolated credentials", () => {
  const input = Object.freeze({
    E2B_API_KEY: "solver-key",
    HOME: "/private/home",
    PYTHONPATH: "/untrusted",
  });
  const child = harborProcessEnvironment(input);
  expect(child.E2B_API_KEY).toBe("solver-key");
  expect(child.HOME).toBe("/private/home");
  expect(child.PYTHONPATH).not.toBe(input.PYTHONPATH);
  expect(input.PYTHONPATH).toBe("/untrusted");
  expect(child.COLUMNS).toBe("320");
  expect(child.HARBOR_TELEMETRY).toBe("off");
});

test("Docker packaging and the process policy pin the same Harbor version", async () => {
  const { HARBOR_VERSION } = await import("../../src/harnesses/harbor/command.js");
  const dockerfile = await Bun.file(new URL("../../Dockerfile", import.meta.url)).text();
  expect(dockerfile.match(/^ARG HARBOR_VERSION=(.+)$/m)?.[1]).toBe(HARBOR_VERSION);
});

test("verifyHarborVersion caches and coalesces checks per binary, re-checking on binary change or failure", async () => {
  const { chmod, mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { HARBOR_VERSION, HarborVersionError, verifyHarborVersion } = await import(
    "../../src/harnesses/harbor/command.js"
  );
  const dir = await mkdtemp(join(tmpdir(), "selfbench-harbor-cache-"));
  const bin = join(dir, "harbor");
  const counter = join(dir, "calls");
  const writeFake = async (output: string, pad = "") => {
    await writeFile(
      bin,
      `#!/bin/sh\necho x >> ${JSON.stringify(counter)}\necho ${JSON.stringify(output)}\n${pad}`,
    );
    await chmod(bin, 0o755);
  };
  try {
    // Wrong version throws HarborVersionError and is never cached.
    await writeFake("0.1.0");
    await expect(verifyHarborVersion({ PATH: dir })).rejects.toBeInstanceOf(HarborVersionError);
    await expect(verifyHarborVersion({ PATH: dir })).rejects.toBeInstanceOf(HarborVersionError);
    expect((await readFile(counter, "utf8")).trim().split("\n")).toHaveLength(2);

    // Concurrent checks for the matching binary coalesce into a single subprocess.
    await writeFake(HARBOR_VERSION);
    await Promise.all(Array.from({ length: 5 }, () => verifyHarborVersion({ PATH: dir })));
    await verifyHarborVersion({ PATH: dir });
    expect((await readFile(counter, "utf8")).trim().split("\n")).toHaveLength(3);

    // Swapping the binary (different size) invalidates the cache and re-verifies.
    await writeFake(HARBOR_VERSION, "# updated binary\n");
    await verifyHarborVersion({ PATH: dir });
    expect((await readFile(counter, "utf8")).trim().split("\n")).toHaveLength(4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
