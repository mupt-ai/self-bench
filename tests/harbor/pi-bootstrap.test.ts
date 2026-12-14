import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPiAgent } from "../../src/harnesses/native/agents/pi-muse.js";
import { createFakeTaskEnv } from "../support/fake-task-env.js";

test("Pi bootstrap stops on a blocked or corrupt Node download before installing Pi", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sb-pi-bootstrap-"));
  try {
    const fake = createFakeTaskEnv();
    const env = await fake.factory("modal").start({
      source: { contextDir: dir, taskName: "pi-bootstrap", resources: {}, buildTimeoutSec: 60 },
      network: { mode: "no-network" },
      env: {},
    });
    let install = "";
    await runPiAgent({
      env: {
        ...env,
        exec: async (command) => {
          if (command.includes("npm install -g")) install = command;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      instruction: "hello",
      model: "provider/model",
      kwargs: {},
      skills: [],
      processEnv: {},
      timeoutMs: 1000,
    });
    for (const [name, body] of Object.entries({
      curl: 'while [ "$#" -gt 0 ] && [ "$1" != -o ]; do shift; done; [ "$#" -ge 2 ] || exit 99; if [ "$MODE" = blocked ]; then echo "network blocked" >&2; exit 35; fi; printf corrupt > "$2"',
      uname: "echo x86_64",
      ldd: "echo glibc",
      tar: 'echo "unexpected unpack" >&2; exit 99',
      npm: 'echo "unexpected install" >&2; exit 99',
    })) {
      const path = join(dir, name);
      await writeFile(
        path,
        `#!/bin/bash
${body}
`,
      );
      await chmod(path, 0o755);
    }
    for (const mode of ["blocked", "corrupt"]) {
      const results = Bun.spawnSync(["bash", "-c", install], {
        env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, MODE: mode },
      });
      expect(results.exitCode).toBe(mode === "blocked" ? 35 : 1);
      expect(results.stderr.toString()).not.toContain("unexpected");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
