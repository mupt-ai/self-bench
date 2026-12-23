import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ParsedTask } from "../../src/harnesses/native/task-config.js";
import { runVerifier } from "../../src/harnesses/native/verifier.js";
import type { TaskEnvironment } from "../../src/sandbox/task-env/index.js";

test("tests find the package manager that setup installed as root", async () => {
  const root = await mkdtemp(join(tmpdir(), "verifier-corepack-"));
  const pnpm = ".cache/node/corepack/v1/pnpm/11.13.1/package.json";
  let found: string | undefined;
  try {
    await mkdir(join(root, "root", pnpm, ".."), { recursive: true });
    await writeFile(join(root, "root", pnpm), "pnpm");
    await mkdir(join(root, "home/verifier"), { recursive: true });
    const env = {
      async exec(command: string) {
        if (command.includes("/tests/test.sh >"))
          found = await readFile(join(root, "home/verifier", pnpm), "utf8").catch(() => undefined);
        else {
          const local = command.replace(/(?<![\w}])\/(root|home|logs|tests)\b/g, `${root}/$1`);
          await Bun.$`bash -c ${local}`.nothrow().quiet();
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
      async downloadDir(_remote: string, local: string) {
        await writeFile(join(local, "reward.json"), '{"reward":1}');
      },
    } as unknown as TaskEnvironment;
    const task = {
      verifierMode: "separate",
      verifierTimeoutSec: 60,
      verifierEnvConfig: {},
      artifactPaths: [],
    } as unknown as ParsedTask;
    const verifierDir = join(root, "out");
    await runVerifier({ env, task, verifierDir, skipTestsUpload: true });
    expect(found).toBe("pnpm");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
