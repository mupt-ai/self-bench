import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testScript } from "../../src/generation/task/verifier.js";
import { handOverAppScript } from "../../src/harnesses/native/verifier-ownership.js";

const HANDOVER = "  find /app -user root -exec chown -h verifier:verifier {} +\n";
const current = testScript(
  "diff --git a/a.test.ts b/a.test.ts\n--- a/a.test.ts\n+++ b/a.test.ts\n",
);
// As tasks built before the handover moved into the script have it.
const old = current.replace(/(?: {2}#[^\n]*\n)+ {2}chown -R verifier:verifier \/app\n/, "");

async function handedOver(script: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "selfbench-handover-"));
  const path = join(root, "test.sh");
  await writeFile(path, script);
  // Twice: a regrade must not add it again.
  for (let run = 0; run < 2; run += 1)
    expect(await Bun.spawn(["bash", "-c", handOverAppScript(path)]).exited).toBe(0);
  const result = await readFile(path, "utf8");
  await rm(root, { recursive: true, force: true });
  return result;
}

test("an old grading script gets the handover between the patch and the held-out locks", async () => {
  expect(old).not.toContain("chown -R verifier:verifier /app");
  const result = await handedOver(old);
  expect(result.split(HANDOVER)).toHaveLength(2);
  expect(result.replace(HANDOVER, "")).toBe(old);
  const at = result.indexOf(HANDOVER);
  expect(at).toBeGreaterThan(result.indexOf("/opt/selfbench/agent.patch ||"));
  expect(at).toBeLessThan(result.indexOf('do protect_held_out_path "$protected_path"'));
});

test("current and hand-written grading scripts are left alone", async () => {
  expect(await handedOver(current)).toBe(current);
  const own = "#!/bin/bash\nfor protected_path in a; do\n  echo\ndone\n";
  expect(await handedOver(own)).toBe(own);
});
