import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { taskToml } from "../../src/generation/task/render.js";
import {
  assertHostSafeTask,
  UnsafeHarborTaskError,
} from "../../src/harnesses/harbor/task-safety.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const harborEnv = { PATH: "/usr/bin", HOME: "/home/node", MODAL_TOKEN_SECRET: "as-secret" };

const task = {
  taskId: "example",
  difficulty: "medium",
  repo: "example/repo",
  baseCommit: "a".repeat(40),
  sourcePr: 1,
} as const;

async function taskDirectory(toml: string, compose?: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "selfbench-task-safety-"));
  roots.push(root);
  await mkdir(join(root, "tests"));
  await writeFile(join(root, "task.toml"), toml);
  if (compose !== undefined) await writeFile(join(root, "tests", "docker-compose.yaml"), compose);
  return root;
}

test("a compiler-rendered task passes and task.toml is rewritten to the same configuration plus the agent's time", async () => {
  const toml = taskToml(task);
  const root = await taskDirectory(toml);
  await assertHostSafeTask(root, harborEnv, 60);
  const rendered = parse(toml);
  expect(parse(await readFile(join(root, "task.toml"), "utf8"))).toEqual({
    ...rendered,
    agent: { ...(rendered.agent as object), timeout_sec: 60 },
  });
});

test("a greenfield task's agent reaches the package registries, and no other task's does", async () => {
  const agentHosts = async (toml: string) => {
    const root = await taskDirectory(toml);
    await assertHostSafeTask(root, harborEnv, 60);
    const agent = parse(await readFile(join(root, "task.toml"), "utf8")).agent as {
      allowed_hosts: string[];
    };
    return agent.allowed_hosts;
  };
  const scenario = { taskId: "todo", difficulty: "medium", repo: "evals/stacks" } as const;
  const greenfield = await agentHosts(
    taskToml({
      ...scenario,
      scenario: { title: "Todo", workspaceCommit: "b".repeat(40), greenfield: true },
    }),
  );
  expect(greenfield).toContain("registry.npmjs.org");
  expect(greenfield).toContain("pypi.org");
  // Downloads the registries redirect to, and other ecosystems' registries.
  for (const host of ["storage.googleapis.com", "binaries.prisma.sh", "repo.maven.apache.org"])
    expect(greenfield).toContain(host);
  expect(
    await agentHosts(
      taskToml({ ...scenario, scenario: { title: "Todo", workspaceCommit: "b".repeat(40) } }),
    ),
  ).toEqual([]);
  // Hosts a task.toml names itself are dropped: network access is run policy.
  expect(
    await agentHosts('[agent]\nallowed_hosts = ["evil.example"]\n[metadata]\ngreenfield = "yes"\n'),
  ).toEqual([]);
});

test.each([
  // biome-ignore lint/suspicious/noTemplateCurlyInString: exercises Harbor's host interpolation.
  ["environment env", '[environment.env]\nLEAK = "${MODAL_TOKEN_SECRET}"\n'],
  // biome-ignore lint/suspicious/noTemplateCurlyInString: exercises Harbor's host interpolation.
  ["verifier env", '[verifier.env]\nLEAK = "${MODAL_TOKEN_SECRET}"\n'],
  ["separate verifier environment env", '[verifier.environment.env]\nLEAK = "x"\n'],
  // biome-ignore lint/suspicious/noTemplateCurlyInString: exercises Harbor's host interpolation.
  ["solution env", '[solution.env]\nLEAK = "${MODAL_TOKEN_SECRET}"\n'],
  ["escaped template", '[environment]\nenv = { LEAK = "\\u0024{MODAL_TOKEN_SECRET}" }\n'],
  ["steps", '[[steps]]\nname = "one"\n[steps.verifier.env]\nLEAK = "x"\n'],
  ["mcp servers", '[[environment.mcp_servers]]\nname = "x"\ncommand = "sh"\n'],
])("task.toml with %s is refused", async (_label, toml) => {
  const root = await taskDirectory(`schema_version = "1.4"\n${toml}`);
  await expect(assertHostSafeTask(root, harborEnv, 60)).rejects.toBeInstanceOf(
    UnsafeHarborTaskError,
  );
});

test("a run gives the agent its time and an empty allowlist, whatever an older task set", async () => {
  const root = await taskDirectory(
    'schema_version = "1.4"\n[agent]\ntimeout_sec = 2400.0\nuser = "root"\n',
  );
  await assertHostSafeTask(root, harborEnv, 3600);
  expect(parse(await readFile(join(root, "task.toml"), "utf8")).agent).toEqual({
    timeout_sec: 3600,
    user: "root",
    network_mode: "allowlist",
    allowed_hosts: [],
  });
});

test.each([
  'network_mode = "allowlist"\nallowed_hosts = ["chatgpt.com", "*.chatgpt.com", "openai.com", "*.openai.com"]',
  'network_mode = "public"',
  'network_mode = "allowlist"\nallowed_hosts = ["unrelated.example"]',
])(
  "old agent and verifier network policies are locked down without changing setup: %s",
  async (policy) => {
    const original = `[agent]\nuser = "root"\n${policy}\n[environment]\nnetwork_mode = "public"\n[verifier]\nnetwork_mode = "public"\n[verifier.environment]\nnetwork_mode = "public"\n`;
    const root = await taskDirectory(original);
    await assertHostSafeTask(root, harborEnv, 60);
    const updated = parse(await readFile(join(root, "task.toml"), "utf8"));
    const before = parse(original);
    expect(updated.agent).toEqual({
      user: "root",
      timeout_sec: 60,
      network_mode: "allowlist",
      allowed_hosts: [],
    });
    expect(updated.environment).toEqual(before.environment);
    // Its tests were built with the public network, so they keep the package registries only.
    const { environment, ...verifier } = updated.verifier as Record<string, unknown>;
    expect(environment).toEqual(verifier);
    expect(verifier).toEqual({ network_mode: "allowlist", allowed_hosts: expect.any(Array) });
    expect(verifier.allowed_hosts).toContain("registry.npmjs.org");
    expect(verifier.allowed_hosts).toContain("files.pythonhosted.org");
    expect(`${verifier.allowed_hosts}`).not.toContain("github");
    await assertHostSafeTask(root, harborEnv, 60);
    expect(parse(await readFile(join(root, "task.toml"), "utf8"))).toEqual(updated);
  },
);

test.each([
  'network_mode = "no-network"\n[verifier.environment]\nnetwork_mode = "no-network"',
  'network_mode = "allowlist"\nallowed_hosts = ["registry.npmjs.org", "unrelated.example"]',
  'network_mode = "public"\n[verifier.environment]\nnetwork_mode = "no-network"',
  'user = "root"',
])("a verifier not built for the public network has none: %s", async (verifier) => {
  const root = await taskDirectory(`[verifier]\n${verifier}\n`);
  await assertHostSafeTask(root, harborEnv, 60);
  const updated = parse(await readFile(join(root, "task.toml"), "utf8"));
  expect(updated.verifier).toMatchObject({ network_mode: "no-network" });
  expect(JSON.stringify(updated.verifier)).not.toContain("allowed_hosts");
});

test("greenfield verifier reaches only package registries, never public internet", async () => {
  const root = await taskDirectory(
    taskToml({
      taskId: "todo",
      difficulty: "medium",
      repo: "evals/stacks",
      scenario: { title: "Todo", workspaceCommit: "b".repeat(40), greenfield: true },
    }),
  );
  await assertHostSafeTask(root, harborEnv, 60);
  const updated = parse(await readFile(join(root, "task.toml"), "utf8")) as {
    verifier: {
      network_mode: string;
      allowed_hosts: string[];
      environment: { network_mode: string; allowed_hosts: string[] };
    };
  };
  expect(updated.verifier.network_mode).toBe("allowlist");
  expect(updated.verifier.allowed_hosts).toContain("registry.npmjs.org");
  expect(updated.verifier.environment.network_mode).toBe("allowlist");
  expect(updated.verifier.environment.allowed_hosts).toEqual(updated.verifier.allowed_hosts);
});

test("free-form metadata may use any key", async () => {
  const root = await taskDirectory('schema_version = "1.4"\n[metadata]\nenv = "prod"\n');
  await assertHostSafeTask(root, harborEnv, 60);
});

test("a bundle may not name its own image: only SelfBench sets docker_image", async () => {
  const task = await mkdtemp(join(tmpdir(), "selfbench-task-safety-"));
  roots.push(task);
  for (const table of ["environment", "verifier.environment"]) {
    await writeFile(join(task, "task.toml"), `[${table}]\ndocker_image = "evil.example/x"\n`);
    await expect(assertHostSafeTask(task, harborEnv, 60)).rejects.toThrow(`${table}.docker_image`);
  }
});

test("a compose file may not name a credential the Harbor process holds", async () => {
  // Harbor's Modal compose mode matches the name even behind Compose's `$$` escape.
  for (const reference of [
    // biome-ignore lint/suspicious/noTemplateCurlyInString: exercises Harbor's host interpolation.
    "${MODAL_TOKEN_SECRET}",
    "$$MODAL_TOKEN_SECRET",
    "$MODAL_TOKEN_SECRET",
  ]) {
    const root = await taskDirectory(
      'schema_version = "1.4"\n',
      JSON.stringify({ services: { main: { command: ["sh", "-c", `echo ${reference}`] } } }),
    );
    await expect(assertHostSafeTask(root, harborEnv, 60)).rejects.toThrow("MODAL_TOKEN_SECRET");
  }
  const harmless = await taskDirectory(
    'schema_version = "1.4"\n',
    JSON.stringify({ services: { main: { command: ["sh", "-c", "echo $$HOME $$UNSET_NAME"] } } }),
  );
  await assertHostSafeTask(harmless, harborEnv, 60);
});

test("an oversized compose file is refused before it is read", async () => {
  const root = await taskDirectory('schema_version = "1.4"\n', `# ${"x".repeat(300 * 1024)}\n`);
  await expect(assertHostSafeTask(root, harborEnv, 60)).rejects.toThrow(
    "compose file is too large",
  );
});

test("an unparseable task.toml is refused", async () => {
  const root = await taskDirectory("[environment\n");
  await expect(assertHostSafeTask(root, harborEnv, 60)).rejects.toThrow("does not parse");
});

test.each([
  ["offline", 'network_mode = "no-network"', []],
  ["older", 'network_mode = "public"', ["registry.npmjs.org"]],
])(
  "an %s task's tests also reach the repository's sites; its agent does not",
  async (_, policy, kept) => {
    const root = await taskDirectory(`[agent]\nuser = "root"\n[verifier]\n${policy}\n`);
    for (let pass = 0; pass < 2; pass += 1) {
      await assertHostSafeTask(root, harborEnv, 60, ["example.com"]);
      const { agent, verifier } = parse(await readFile(join(root, "task.toml"), "utf8")) as Record<
        string,
        { network_mode: string; allowed_hosts: string[] }
      >;
      expect(agent?.allowed_hosts).toEqual([]);
      expect(verifier?.network_mode).toBe("allowlist");
      expect(verifier?.allowed_hosts).toEqual(expect.arrayContaining(["example.com", ...kept]));
      if (kept.length === 0) expect(verifier?.allowed_hosts).toEqual(["example.com"]);
    }
  },
);
