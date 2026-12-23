import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ParsedTask } from "../../src/harnesses/native/task-config.js";
import { runVerifier } from "../../src/harnesses/native/verifier.js";
import type { TaskEnvironment } from "../../src/sandbox/task-env/index.js";

test("grading ends with the tests, even if a service they started keeps running", async () => {
  const root = await mkdtemp(join(tmpdir(), "verifier-services-"));
  const verifierDir = join(root, "out");
  let service = 0;
  try {
    await mkdir(join(root, "tests"));
    await writeFile(
      join(root, "tests/test.sh"),
      `sleep 60 &
echo $! > ${root}/service
echo "5 passed"
echo "a warning" >&2
echo '{"reward":1}' > ${root}/logs/verifier/reward.json
exit 3`,
    );
    let exitCode: number | undefined;
    const env = {
      async exec(command: string) {
        const local = command.replace(/(?<![\w}"])\/(root|home|logs|tests)\b/g, `${root}/$1`);
        // As a sandbox does, this waits until everything holding the command's output is gone.
        const ran = await Bun.$`bash -c ${local}`.nothrow().quiet();
        exitCode = ran.exitCode;
        return { stdout: `${ran.stdout}`, stderr: `${ran.stderr}`, exitCode: ran.exitCode };
      },
      async downloadDir(_remote: string, local: string) {
        await Bun.$`cp -R ${root}/logs/verifier/. ${local}`.quiet();
      },
    } as unknown as TaskEnvironment;
    const task = {
      verifierMode: "separate",
      verifierTimeoutSec: 60,
      verifierEnvConfig: {},
      artifactPaths: [],
    } as unknown as ParsedTask;
    const rewards = await runVerifier({ env, task, verifierDir, skipTestsUpload: true });
    service = Number(await readFile(join(root, "service"), "utf8"));
    expect(rewards).toEqual({ reward: 1 });
    expect(exitCode).toBe(3);
    expect(await readFile(join(verifierDir, "test-stdout.txt"), "utf8")).toBe("5 passed\n");
    expect(await readFile(join(verifierDir, "test-stderr.txt"), "utf8")).toBe("a warning\n");
    // The service was still running when grading ended.
    expect(() => process.kill(service, 0)).not.toThrow();
  } finally {
    if (service) process.kill(service);
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
