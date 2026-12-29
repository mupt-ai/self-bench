import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ApplicationFailure } from "@temporalio/common";
import { LocalArtifactStore } from "../../src/artifacts/index.js";
import { freezeRegistryTasks } from "../../src/evaluation/frozen-tasks.js";
import { assertTasksFitSandbox } from "../../src/evaluation/resource-check.js";
import { checkRegistryTask } from "../../src/harbor/registry/registry-tasks.js";
import { prepareHarborRun, refuseWithoutRetry } from "../../src/harbor/tasks/task-safety.js";
import { fakeHarborRegistry, harborTaskToml, publishedTask } from "../support/harbor-registry.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function directory(files: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "selfbench-unsupported-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}

const environment = (line: string) =>
  harborTaskToml("x/y").replace("[environment]\n", `[environment]\n${line}\n`);

test.each([
  ["several steps", `${harborTaskToml("x/y")}\n[[steps]]\nname = "one"\n`],
  ["a GPU or TPU", environment("gpus = 1")],
  ["windows sandboxes", environment('os = "windows"')],
  ["an environment health check", environment('healthcheck = { command = "true" }')],
  ["environment variables for its sandbox", environment('env = { MODE = "strict" }')],
  ["its own agent skills", environment('skills_dir = "/app/skills"')],
  [
    "files or commands from another service's container",
    `artifacts = [{ source = "/data", service = "db" }]\n${harborTaskToml("x/y")}`,
  ],
])("a published task that uses %s is refused by name", async (feature, toml) => {
  const task = await directory({ ...publishedTask("x/y").files, "task.toml": toml });
  await expect(checkRegistryTask(task, {})).rejects.toThrow(
    `This task uses ${feature}, which SelfBench can't run yet`,
  );
});

test("settings left at what we do run are not refused", async () => {
  const toml = environment('gpus = 0\nos = "linux"\nenv = {}');
  const task = await directory({ ...publishedTask("x/y").files, "task.toml": toml });
  await expect(checkRegistryTask(task, {})).resolves.toBeDefined();
});

test("a Compose task runs on Docker alone: refused when a batch starts, and again by its trial", async () => {
  const compose = "services:\n  main:\n    build: .\n  db:\n    image: postgres\n";
  const plain = publishedTask("x/plain");
  const composed = publishedTask("x/composed", { "environment/docker-compose.yaml": compose });
  const store = new LocalArtifactStore(await directory());
  const harbor = fakeHarborRegistry({ "x/set": [plain, composed] });
  const tasks = await freezeRegistryTasks(store, ["x/set"], {}, harbor.fetch);
  expect(tasks.filter((task) => task.compose).map((task) => task.taskId)).toEqual(["x/composed"]);
  expect(assertTasksFitSandbox(tasks, { kind: "docker" })).toEqual([]);
  expect(() => assertTasksFitSandbox(tasks, { kind: "modal" })).toThrow(
    "Cloud sandboxes can't run Docker Compose, used by x/composed.",
  );

  // One added before tasks recorded it, or an older SelfBench task with services, meets the trial.
  const task = await directory(composed.files);
  const run = (sandbox: "docker" | "e2b") =>
    prepareHarborRun(task, dirname(task), {}, { sandbox, published: true });
  await expect(run("docker")).resolves.toBeDefined();
  const refused = await run("e2b")
    .catch(refuseWithoutRetry)
    .catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(ApplicationFailure);
  expect((refused as ApplicationFailure).nonRetryable).toBeTrue();
  expect(String(refused)).toContain("Docker Compose on a cloud sandbox");
});
