import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { IMPORT_CHUNK_BYTES, PRIVATE_IMPORT_REF } from "../src/contracts/harbor-registry.js";
import { createBenchmarkStore } from "../src/db/benchmarks.js";
import { initialEvaluation, saveEvaluation } from "../src/evaluation/store.js";
import { evaluationInput, evaluationServer } from "./support/evaluation-fixture.js";
import { memoryVault } from "./support/evaluation-vault.js";
import { publishedTask } from "./support/harbor-registry.js";
import { gzippedTar } from "./support/tar.js";
import { testKey } from "./support/test-key.js";

const exec = promisify(execFile);
const name = "local/synthetic";
const importedScope = ["--import", name];
const registry = "local/public-fixture";
const taskId = "local/hello";
const fixtureEnv = (from: string) => ({ XDG_CONFIG_HOME: from, PATH: process.env.PATH });

function cliAt(origin: string, config: string, secret: string) {
  const built = process.env.SELFBENCH_TEST_CLI;
  const command = built ? "node" : process.execPath;
  const prefix = built ? [resolve(built)] : ["run", "src/api/cli/bin.ts"];
  return (args: string[]) =>
    exec(command, [...prefix, ...args], {
      env: {
        ...fixtureEnv(config),
        SELFBENCH_API_URL: origin,
        SELFBENCH_API_KEY: secret,
        SELFBENCH_ORG: "avyay",
      },
    });
}

async function makeArchives(directory: string) {
  const { files } = publishedTask(taskId);
  const dataset = join(directory, "synthetic.tar.gz");
  const replacement = join(directory, "replacement.tar.gz");
  await writeFile(
    dataset,
    await gzippedTar({
      "dataset.toml": `[dataset]\nname="${name}"\n[[tasks]]\nname="${taskId}"\n`,
      ...Object.fromEntries(Object.entries(files).map(([key, value]) => [`hello/${key}`, value])),
      // Innocuous binary-like data in regular files forces multiple HTTP requests.
      ...Object.fromEntries(
        Array.from({ length: 3 }, (_, i) => [
          `hello/environment/pad-${i}.txt`,
          randomBytes(3 * 1024 * 1024).toString("base64"),
        ]),
      ),
    }),
  );
  await writeFile(
    replacement,
    await gzippedTar({ ...files, "instruction.md": "Write goodbye.txt.\n" }),
  );
  return { dataset, replacement };
}

test("CLI uses the real scoped API for private Harbor import, replacement, and evaluation", async () => {
  const vault = memoryVault();
  const fixture = await evaluationServer(vault, {
    registryCatalog: async () => [{ name: registry, tasks: 1 }],
  });
  try {
    const { dataset, replacement } = await makeArchives(fixture.directory);
    expect(Bun.file(dataset).size).toBeGreaterThan(IMPORT_CHUNK_BYTES);
    const write = await fixture.apiKeys.create(fixture.user.id, { name: "write", scope: "write" });
    const read = await fixture.apiKeys.create(fixture.user.id, { name: "read", scope: "read" });
    const outside = await fixture.apiKeys.create(fixture.outsider.id, {
      name: "outside",
      scope: "write",
    });
    const cli = cliAt(fixture.origin, fixture.directory, write.secret);
    const readCli = cliAt(fixture.origin, fixture.directory, read.secret);
    const foreignCli = cliAt(fixture.origin, fixture.directory, outside.secret);
    const show = async (args: string[]) => JSON.parse((await cli(args)).stdout);
    expect((await cli(["--help"])).stdout).toMatch(/review\s+Code Review:/);
    const store = createBenchmarkStore(fixture.db);
    await store.start({
      orgId: fixture.repo.orgId,
      addedBy: fixture.user.id,
      name: registry,
      ref: "latest",
      strandedBefore: new Date(0),
    });
    expect((await show(["public", "registry"])).datasets).toEqual([{ name: registry, tasks: 1 }]);
    await expect(readCli(["custom", "import", dataset])).rejects.toThrow(/read.only/i);
    const receipt = await show(["custom", "import", dataset, "--json"]);
    expect(receipt.benchmark).toMatchObject({
      name,
      status: "ready",
      tasks: 1,
      ref: PRIVATE_IMPORT_REF,
    });
    expect(
      (await show(["custom", "imports"])).benchmarks.map(({ name }: { name: string }) => name),
    ).toEqual([name]);
    expect(
      (await show(["public", "list"])).benchmarks.map(({ name }: { name: string }) => name),
    ).toEqual([registry]);
    await expect(foreignCli(["custom", "show", ...importedScope])).rejects.toThrow(
      "Organization not found",
    );
    await expect(cli(["custom", "delete", "--import", registry])).rejects.toThrow(
      "Benchmark not found",
    );
    await expect(cli(["release", "publish", ...importedScope])).rejects.toThrow(
      "Private imports cannot be released",
    );
    await expect(cli(["results", ...importedScope, "--public", registry])).rejects.toThrow(
      "name one of",
    );
    const original = (await show(["task", "list", ...importedScope])).tasks[0];
    const files = await show(["task", "show", taskId, ...importedScope]);
    expect(JSON.stringify(files)).toContain("Write hello.txt.");
    const updated = await show(["task", "replace", taskId, replacement, ...importedScope]);
    expect(updated.task).toMatchObject({ taskId });
    expect(updated.task.runId).not.toEqual(original.runId);
    const credential = async (kind: string) => {
      const reply = await fixture.request("/api/orgs/avyay/credentials", {
        method: "POST",
        body: JSON.stringify({ name: kind, kind, value: testKey(kind) }),
      });
      expect(reply.status).toBe(201);
      return (await reply.json()).id;
    };
    const batch = await show([
      "run",
      "create",
      ...importedScope,
      "--model",
      "gpt-6-sol",
      "--credential",
      await credential("openai"),
      "--harness",
      "codex",
      "--sandbox",
      "e2b",
      "--sandbox-credential",
      await credential("e2b"),
    ]);
    expect(batch.runs).toHaveLength(1);
    expect(fixture.starts).toHaveLength(1);
    expect(fixture.starts[0]?.tasks[0]?.runId).toBe(updated.task.runId);
    expect(fixture.starts[0]?.explainFailures).toBeUndefined();
    expect((await show(["run", "batch", "show", batch.id, ...importedScope])).id).toBe(batch.id);
    expect((await show(["results", ...importedScope])).tasks).toBe(1);
    if (process.env.SELFBENCH_PARITY_DEMO === "1")
      console.log(
        `Smoke: discovered Code Review; imported ${name} in 2 chunks; replaced ${taskId}; started and read batch of 1 run via synthetic starter; read JSON results.\nSafety: read key and foreign workspace denied; imported benchmark cannot publish; no provider or sandbox called.`,
      );
  } finally {
    await fixture.close();
  }
}, 30_000);

test("CLI resumes a blocked run without submitting a new batch", async () => {
  const fixture = await evaluationServer();
  try {
    const key = await fixture.apiKeys.create(fixture.user.id, { name: "write", scope: "write" });
    const run = initialEvaluation({ ...evaluationInput(), repoId: fixture.repo.id }, "Synthetic");
    await saveEvaluation(fixture.artifacts, {
      ...run,
      status: "running",
      blocked: {
        category: "infra",
        reason: "Synthetic transient failure",
        blockedAt: new Date().toISOString(),
        failedTrialIndex: 0,
        retryableGradingCount: 0,
        transient: true,
      },
    });
    const cli = cliAt(fixture.origin, fixture.directory, key.secret);
    const output = await cli(["run", "resume", run.id, "--repo", "avyay/repo", "--json"]);
    expect(JSON.parse(output.stdout)).toMatchObject({ id: run.id, status: "running" });
    expect(fixture.resumes).toHaveLength(1);
    expect(fixture.starts).toHaveLength(0);
  } finally {
    await fixture.close();
  }
});
