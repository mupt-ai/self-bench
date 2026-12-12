import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { registryReference } from "../../src/contracts/harbor-registry.js";
import {
  checkRegistryTask,
  downloadRegistryTasks,
} from "../../src/harnesses/harbor/registry-tasks.js";
import { UnsafeHarborTaskError } from "../../src/harnesses/harbor/task-safety.js";
import { fakeHarborRegistry, harborTaskToml, publishedTask } from "../support/harbor-registry.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function temporary(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "selfbench-registry-task-"));
  roots.push(root);
  return root;
}

async function taskDirectory(files: Record<string, string>): Promise<string> {
  const root = await temporary();
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}

const harborEnv = {
  PATH: "/usr/bin",
  HOME: "/home/node",
  MODAL_TOKEN_SECRET: "as-secret",
};

test("registry references name an org's task or dataset, at latest unless a ref is given", () => {
  expect(registryReference("terminal-bench/terminal-bench-2")).toBe(
    "terminal-bench/terminal-bench-2@latest",
  );
  expect(registryReference("snorkel-ai/senior-swe-bench-v2026.06@3")).toBe(
    "snorkel-ai/senior-swe-bench-v2026.06@3",
  );
  const digest = `sha256:${"f".repeat(64)}`;
  expect(registryReference(`hello-world/hello-world@${digest}`)).toBe(
    `hello-world/hello-world@${digest}`,
  );
  for (const invalid of [
    "hello-world",
    "--registry-url=https://example.com/x",
    "-o/name",
    "org/-name",
    "../org/name",
    "org/name/extra",
    "org/name@",
    "org/name@-x",
    "org/name with space",
    "org/name;rm -rf /",
    "https://example.com/org/name",
  ])
    expect(() => registryReference(invalid)).toThrow("org/name@ref");
});

test("a download fetches public tasks over HTTPS and unpacks each task into packages/<org>/<name>/<digest>", async () => {
  const zeta = publishedTask("org/zeta");
  const alpha = publishedTask("other/alpha");
  const harbor = fakeHarborRegistry({
    "org/dataset@latest": [zeta, alpha],
  });
  const root = await temporary();
  const tasks = await downloadRegistryTasks("org/dataset", root, { fetch: harbor.fetch });
  expect(tasks.map(({ name, digest }) => ({ name, digest }))).toEqual([
    { name: "org/zeta", digest: `sha256:${zeta.digest}` },
    { name: "other/alpha", digest: `sha256:${alpha.digest}` },
  ]);
  const first = tasks[0];
  if (!first) throw new Error("Missing task");
  expect(await readFile(join(first.directory, "task.toml"), "utf8")).toBe(
    harborTaskToml("org/zeta"),
  );
});

test("a download whose archive contents do not match the declared content_hash is rejected", async () => {
  const tampered = { ...publishedTask("org/tampered"), digest: "f".repeat(64) };
  const harbor = fakeHarborRegistry({ "org/tampered@latest": [tampered] });
  await expect(
    downloadRegistryTasks("org/tampered", await temporary(), { fetch: harbor.fetch }),
  ).rejects.toThrow("content hash mismatch");
});

test("a download that finds no package tasks or an unknown package is refused", async () => {
  const empty = fakeHarborRegistry({ "org/empty@latest": [] });
  await expect(
    downloadRegistryTasks("org/empty", await temporary(), { fetch: empty.fetch }),
  ).rejects.toThrow("has no tasks");
  await expect(
    downloadRegistryTasks("org/missing", await temporary(), { fetch: empty.fetch }),
  ).rejects.toThrow("not found");
});

test("a registry task is checked as published and left unchanged, with its own limits", async () => {
  const published: Record<string, string> = {
    ...publishedTask("terminal-bench/build").files,
    "task.toml": harborTaskToml(
      "terminal-bench/build",
      'docker_image = "someone/build:1"\ncpus = 2\nmemory = "4G"\nstorage_mb = 10240\n',
    ),
  };
  const directory = await taskDirectory(published);
  // Build, agent, and verifier: 600 + 120 + 120 seconds.
  expect(await checkRegistryTask(directory, harborEnv)).toEqual({
    minutes: 14,
    judge: { variables: [], required: [] },
    resources: { cpus: 2, memoryMb: 4096, storageMb: 10240 },
  });
  for (const [path, text] of Object.entries(published))
    expect(await readFile(join(directory, path), "utf8")).toBe(text);

  // A prebuilt image alone, with no Dockerfile, is the task as published too; a task with no
  // agent limit is bounded by SelfBench's default (Harbor still runs it without one).
  const { "environment/Dockerfile": _, ...withoutDockerfile } = published;
  const prebuilt = await taskDirectory({
    ...withoutDockerfile,
    "task.toml": harborTaskToml("x/y", 'docker_image = "someone/build:1"\n').replace(
      "[agent]\ntimeout_sec = 120.0\n",
      "",
    ),
  });
  expect((await checkRegistryTask(prebuilt, harborEnv)).minutes).toBe(10 + 40 + 2);

  // An LLM judge's key and literal settings are the task as published too: the run fills the key
  // from the benchmark's judge credential.
  const judged = await taskDirectory({
    ...published,
    "task.toml": harborTaskToml("x/judged").replace(
      "[verifier.env]\n",
      `[verifier.env]\nANTHROPIC_API_KEY = "\${ANTHROPIC_API_KEY}"\nMODE = "strict"\n`,
    ),
  });
  expect((await checkRegistryTask(judged, harborEnv)).judge).toEqual({
    variables: ["ANTHROPIC_API_KEY"],
    required: ["ANTHROPIC_API_KEY"],
  });
});

test("a registry task may set any task.toml key: MCP servers, skills, and steps run as published", async () => {
  const toml = harborTaskToml("x/y")
    .replace(
      "mcp_servers = []",
      'mcp_servers = [{ name = "x", transport = "sse", url = "http://mcp:3080/sse" }]',
    )
    .replace("[environment]\n", '[environment]\nskills_dir = "/app/.agents/skills"\n');
  const directory = await taskDirectory({
    ...publishedTask("x/y").files,
    "task.toml": `${toml}\n[[steps]]\nname = "one"\n`,
  });
  await expect(checkRegistryTask(directory, harborEnv)).resolves.toBeDefined();
});

test.each([
  [
    "a solution env",
    {
      "task.toml": `${harborTaskToml("x/y")}LEAK = "\${MODAL_TOKEN_SECRET}"\n`,
    },
  ],
  [
    "an MCP header reading a host secret",
    {
      "task.toml": `${harborTaskToml("x/y").replace(
        "mcp_servers = []",
        'mcp_servers = [{ name = "x", transport = "sse", url = "http://mcp:3080/sse", headers = { Authorization = "Bearer ${MODAL_TOKEN_SECRET}" } }]',
      )}`,
    },
  ],
  [
    "an MCP header defaulting a host secret",
    {
      "task.toml": `${harborTaskToml("x/y").replace(
        "mcp_servers = []",
        'mcp_servers = [{ name = "x", transport = "sse", url = "http://mcp:3080/sse", headers = { Authorization = "${MODAL_TOKEN_SECRET:-none}" } }]',
      )}`,
    },
  ],
  [
    "a compose file reading a host secret",
    {
      "environment/docker-compose.yaml":
        "services:\n  main:\n    environment:\n      - K=$MODAL_TOKEN_SECRET\n",
    },
  ],
  ["an unparseable task.toml", { "task.toml": "[task\n" }],
])("a registry task with %s is refused", async (_label, change) => {
  const files: Record<string, string> = { ...publishedTask("x/y").files };
  for (const [path, text] of Object.entries(change)) {
    if (text === undefined) delete files[path];
    else files[path] = text;
  }
  const directory = await taskDirectory(files);
  await expect(checkRegistryTask(directory, harborEnv)).rejects.toBeInstanceOf(
    UnsafeHarborTaskError,
  );
});
