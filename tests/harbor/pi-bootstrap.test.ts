import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preparePi } from "../../src/harnesses/native/agents/pi-bootstrap.js";
import { createFakeTaskEnv } from "../support/fake-task-env.js";

async function fakeEnvironment() {
  return createFakeTaskEnv()
    .factory("modal")
    .start({
      source: {
        contextDir: tmpdir(),
        taskName: "pi-bootstrap",
        resources: {},
        buildTimeoutSec: 60,
      },
      network: { mode: "no-network" },
      env: {},
    });
}

test("Pi preparation rejects a non-registry version before touching the task", async () => {
  const env = await fakeEnvironment();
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

test("Pi preparation stops before npm on a blocked or corrupt Node download", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sb-pi-bootstrap-"));
  try {
    await writeFile(
      join(dir, "curl"),
      `#!/bin/bash
while [ "$#" -gt 0 ] && [ "$1" != -o ]; do shift; done
[ "$#" -ge 2 ] || exit 99
if [ "$MODE" = blocked ]; then echo 'network blocked ETIMEDOUT' >&2; exit 35; fi
printf corrupt > "$2"
`,
      { mode: 0o755 },
    );
    await writeFile(join(dir, "npm"), "#!/bin/bash\necho unexpected npm >&2; exit 99\n", {
      mode: 0o755,
    });
    const module = new URL("../../src/harnesses/native/agents/pi-bootstrap.ts", import.meta.url)
      .href;
    const script = `import { preparePi } from ${JSON.stringify(module)};
const cancel = new AbortController();
try {
  await preparePi({
    env: {
      exec: async () => ({ exitCode: 0, stdout: 'x86_64', stderr: '' }),
      uploadDir: async () => { throw new Error('unexpected upload'); },
    },
    kwargs: {}, timeoutMs: 1000, signal: cancel.signal,
    onLog(line) { console.log(line); cancel.abort(); },
  }, () => false);
  process.exitCode = 99;
} catch (error) {
  if (!cancel.signal.aborted) throw error;
}`;
    for (const mode of ["blocked", "corrupt"]) {
      const result = Bun.spawnSync([process.execPath, "-e", script], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, MODE: mode },
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toContain(
        mode === "blocked" ? "network blocked" : "checksum mismatch",
      );
      expect(result.stdout.toString()).not.toContain("unexpected");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
