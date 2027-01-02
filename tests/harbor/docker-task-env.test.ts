import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDockerTaskEnvDriver } from "../../src/harbor/sandboxes/docker.js";
import type { TaskEnvironment } from "../../src/harbor/sandboxes/types.js";
import { runCommand } from "../../src/lib/process.js";

// Actual subprocess I/O and the driver's shell commands, without a Docker daemon.
// Only Docker container creation/removal and a transport failure are simulated.
async function withTaskEnv(
  check: (env: TaskEnvironment, directory: string, breakTransfer: () => void) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "sb-docker-read-"));
  let failTransfer = false;
  const command: typeof runCommand = async (binary, args, options) => {
    expect(binary).toBe("docker");
    if (args[0] === "run") return { exitCode: 0, stdout: "container\n", stderr: "" };
    if (args[0] === "rm") return { exitCode: 0, stdout: "", stderr: "" };
    expect(args[0]).toBe("exec");
    expect(args.slice(-3, -1)).toEqual(["bash", "-c"]);
    return await runCommand(
      "bash",
      failTransfer
        ? ["-c", "printf 'partial bytes'; echo 'connection to daemon lost' >&2; exit 125"]
        : args.slice(-2),
      options,
    );
  };
  try {
    const env = await createDockerTaskEnvDriver(command).start({
      source: {
        dockerImage: "fixture",
        contextDir: directory,
        taskName: "docker-file-read",
        resources: {},
        buildTimeoutSec: 60,
      },
      network: { mode: "no-network" },
      env: { PATH: process.env.PATH },
    });
    try {
      await check(env, directory, () => {
        failTransfer = true;
      });
    } finally {
      await env.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

test("Docker file reads preserve binary bytes beyond the command log limit", async () => {
  await withTaskEnv(async (env, directory) => {
    const path = join(directory, "solver's archive.bin");
    const expected = randomBytes(9 * 1024 * 1024);
    await writeFile(path, expected);
    const received = await env.readFile(path);
    if (!received) throw new Error("Fixture was not read");
    expect(received.length).toBe(expected.length);
    expect(digest(received)).toBe(digest(expected));

    const empty = join(directory, "empty");
    await writeFile(empty, "");
    expect(await env.readFile(empty)).toEqual(Buffer.alloc(0));
    expect(await env.readFile(join(directory, "missing"))).toBeUndefined();
  });
});

test("Docker readFile reports failed transfers instead of claiming the file is absent", async () => {
  await withTaskEnv(async (env, directory, breakTransfer) => {
    const path = join(directory, "solver.txt");
    await writeFile(path, "solver result");
    breakTransfer();
    await expect(env.readFile(path)).rejects.toThrow("connection to daemon lost");
  });
});

test("Docker directory download extracts an archive larger than the log limit without corruption", async () => {
  await withTaskEnv(async (env, directory) => {
    const source = join(directory, "solver's output");
    const destination = join(directory, "extracted");
    await mkdir(source);
    // Incompressible bytes make the transferred gzip archive exceed the 8 MiB log limit.
    const expected = randomBytes(9 * 1024 * 1024);
    await writeFile(join(source, "binary"), expected);
    await env.downloadDir(source, destination);
    const received = await readFile(join(destination, "binary"));
    expect(received.length).toBe(expected.length);
    expect(digest(received)).toBe(digest(expected));
  });
});
