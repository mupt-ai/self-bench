import { expect, test } from "bun:test";
import { Readable } from "node:stream";
import { parse } from "smol-toml";
import { rewriteTaskToml } from "../../src/artifacts/rewrite-archive.js";
import { taskToml } from "../../src/generation/task/render.js";
import { limitsOf, tomlWithLimits, withLimits } from "../../src/harnesses/harbor/task-limits.js";
import { e2bTemplateName } from "../../src/sandbox/task-env/e2b-template.js";
import { gzippedTar, tarEntries } from "../support/tar.js";

type Config = Record<string, Record<string, unknown>>;
const read = (text: string) => parse(text) as Config;
const built = taskToml({
  taskId: "fix-rows",
  difficulty: "medium",
  repo: "acme/app",
  baseCommit: "a".repeat(40),
  sourcePr: 7,
});
const OLDER = `[agent]
timeout_sec = 600.0
allowed_hosts = ["chatgpt.com"]
[environment]
cpus = 2
memory = "4G"
[verifier]
timeout_sec = 1000.0
network_mode = "public"
[verifier.environment]
memory = "4G"
network_mode = "public"
`;

test("a new task says its own limits, which writing them out leaves alone", () => {
  expect(limitsOf(read(built))).toEqual({
    cpus: 4,
    memoryMb: 8192,
    storageMb: 20_480,
    agentMinutes: 40,
    testMinutes: 30,
    agentHosts: [],
    testHosts: [],
  });
  expect(withLimits(read(built))).toEqual(read(built));
});

test("an older task keeps what every run gave it, and an edit changes only what it names", () => {
  const before = limitsOf(read(OLDER));
  expect(before).toMatchObject({ cpus: 2, memoryMb: 4096, agentMinutes: 40, agentHosts: [] });
  expect(before.testHosts).toContain("registry.npmjs.org");
  expect(before.testHosts.join()).not.toContain("github");

  const edited = read(tomlWithLimits(OLDER, { memoryMb: 16_384, addedTestHosts: ["example.com"] }));
  expect(limitsOf(edited)).toEqual({
    ...before,
    memoryMb: 16_384,
    testHosts: [...before.testHosts, "example.com"],
  });
  // Both sandboxes grow, Harbor's older `memory` goes, and the tests' time stays to the second.
  expect(edited.environment).toEqual({ cpus: 2, memory_mb: 16_384 });
  expect(edited.verifier).toMatchObject({ timeout_sec: 1000, environment: { memory_mb: 16_384 } });
  expect(JSON.stringify(edited)).not.toContain('"memory"');
  // Reading an edited file again changes nothing.
  expect(withLimits(edited)).toEqual(edited);
});

test("edited sites replace a task's own, and a file never opens the internet", () => {
  const limits = {
    agentHosts: ["docs.example.com"],
    testHosts: [],
    agentMinutes: 60,
    testMinutes: 5,
  };
  const edited = read(tomlWithLimits(built, limits));
  expect(edited.agent).toMatchObject({ timeout_sec: 3600, allowed_hosts: ["docs.example.com"] });
  expect(edited.verifier).toMatchObject({ timeout_sec: 300, network_mode: "no-network" });
  const open = read(built.replaceAll('network_mode = "no-network"', 'network_mode = "public"'));
  expect(limitsOf(open).testHosts).toContain("pypi.org");
  expect(limitsOf(open).testHosts.join()).not.toContain("github");
  expect(JSON.stringify(withLimits(open).verifier)).not.toContain('"public"');
});

test("a downloaded bundle carries the edited task.toml and every other file as it was", async () => {
  const bundle = await gzippedTar({
    "harbor-task/task.toml": built,
    "harbor-task/tests/test.sh|755": "#!/bin/sh\n",
    "harbor-task/environment/repo.tar.gz": "x".repeat(300_000),
  });
  const chunks: Buffer[] = [];
  const stream = rewriteTaskToml(Readable.from([bundle]), (text) =>
    tomlWithLimits(text, { cpus: 8 }),
  );
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  const [toml, ...rest] = await tarEntries(Buffer.concat(chunks));
  expect(limitsOf(read(toml?.text ?? "")).cpus).toBe(8);
  expect(rest).toEqual((await tarEntries(bundle)).slice(1));

  const broken = rewriteTaskToml(Readable.from([Buffer.from("not gzip")]), (text) => text);
  await expect(
    (async () => {
      for await (const _ of broken);
    })(),
  ).rejects.toThrow();
});

test("a resized task gets an E2B template of its own; the usual size keeps its name", async () => {
  const name = (taskName: string, resources: { cpus?: number; memoryMb?: number }) =>
    e2bTemplateName({ contextDir: "/nonexistent", taskName, resources, buildTimeoutSec: 60 });
  const usual = await name("selfbench/fix-rows", { cpus: 4, memoryMb: 8192 });
  expect(await name("selfbench/fix-rows", { cpus: 4, memoryMb: 16_384 })).not.toBe(usual);
  expect(usual).toMatch(/^selfbench__fix-rows__[a-f0-9]{12}-sb1$/);
  expect(await name("org/theirs", { cpus: 2 })).toBe(await name("org/theirs", {}));
});
