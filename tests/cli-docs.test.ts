import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readDocs } from "../src/api/cli/docs-github.js";
import { selectDocs } from "../src/api/cli/docs-picker.js";
import { cannedCli } from "./support/cli-replies.js";

beforeEach(() => {
  process.env.GITHUB_API_URL = "https://api.github.com";
});
const env = { ...process.env };
afterEach(() => {
  process.env = { ...env };
});
const repos = "/api/orgs/team/repos";
const target = `${repos}/evals/docs-123`;
const source = {
  kind: "github",
  fullName: "acme/sdk",
  docsDataset: "evals/docs-123",
  docsGithubId: 42,
  docsGithubApiUrl: "https://api.github.com",
};
const dataset = { kind: "eval", fullName: source.docsDataset };
const task = { runId: "scn", taskId: "use" };
const sha = "a".repeat(40);
const head = "b".repeat(40);
const tree = (sha: string) => ({
  truncated: false,
  tree: [{ mode: "100644", path: "README.md", size: 1, sha }],
});
const replies: Record<string, unknown> = {
  [`GET ${repos}`]: { repos: [source, dataset] },
  [`GET ${repos}/acme/sdk/generation-options`]: {
    available: true,
    managed: { sandbox: true, models: false },
    sandboxes: [],
  },
  "GET /repos/acme/sdk": { id: 42, full_name: "acme/sdk", default_branch: "main" },
  "GET /repositories/42/git/trees/main?recursive=1": tree(sha),
  [`GET /repositories/42/git/blobs/${sha}`]: { encoding: "base64", content: "YQ==" },
  [`GET ${target}/tasks`]: {
    tasks: [
      { ...task, state: "accepted" },
      { runId: "other", taskId: "pending", state: "needs_review" },
    ],
  },
  [`GET ${target}/environments`]: { environments: [] },
  [`POST ${target}/environments/docs`]: { environment: { id: 1 } },
  [`GET ${target}/environments/1`]: { tasks: [{ task, state: "accepted" }] },
  [`POST ${target}/evaluations/batches`]: { id: "batch" },
};
const docs = (args: string[], extra: Record<string, unknown> = {}) =>
  cannedCli(["docs", ...args, "--org", "team", "--repo", "acme/sdk"], { ...replies, ...extra });

test("docs connect and disconnect only touch the docs list", async () => {
  const add = await docs(["connect"], { [`POST ${repos}`]: { repo: source } });
  expect(add.sent[0]?.body).toEqual({ fullName: "acme/sdk", list: "docs-checks" });
  const path = `${repos}/acme/sdk?list=docs-checks`;
  const remove = await docs(["disconnect"], { [`DELETE ${path}`]: { ok: true } });
  expect(remove.sent).toEqual([{ method: "DELETE", path }]);
});
test("docs add initializes the same dataset as the web app and sends only the selected archive", async () => {
  const result = await docs(["add", "--paths", "README.md", "Use the SDK"], {
    [`GET ${repos}`]: { repos: [source] },
    "POST /api/orgs/team/evals": { repo: dataset },
    [`POST ${target}/tasks/from-scenario`]: { task },
  });
  expect(result.sent.at(-2)?.body).toEqual({ name: "docs-123" });
  expect(result.sent.at(-1)?.body).toMatchObject({
    title: "Use the SDK",
    scenario: expect.stringContaining("consumer project"),
    attachments: [{ name: "docs.tar.gz", content: expect.any(String) }],
  });
});
test("docs add supports the same title and difficulty as the task dialog", async () => {
  const result = await docs(
    ["add", "--paths", "README.md", "Use the SDK", "--title", "Delivery", "--difficulty", "hard"],
    {
      [`POST ${target}/tasks/from-scenario`]: { task },
    },
  );
  expect(result.sent.at(-1)?.body).toMatchObject({
    title: "Delivery",
    difficulty: "hard",
    scenario: expect.stringContaining("Use the SDK"),
  });
});
test("docs approval and results use the scenario dataset without GitHub access", async () => {
  const approved = await docs(["approve", "scn/use"], {
    [`PUT ${target}/tasks/scn/use/review`]: { task },
  });
  expect(approved.sent.at(-1)?.body).toEqual({ decision: "approve" });
  const results = await docs(["results"], {
    [`GET ${target}/evaluations/results`]: { configurations: [] },
  });
  expect(results.printed).toEqual({ configurations: [] });
});
test("docs run compares only approved tasks against the baseline", async () => {
  const result = await docs([
    "run",
    "--paths",
    "README.md",
    "--model",
    "gpt-6.1-sol",
    "--harness",
    "codex",
  ]);
  expect(
    result.sent.find((item) => item.method === "POST" && item.path.endsWith("/environments/docs"))
      ?.body,
  ).toMatchObject({
    generation: {
      verificationOnly: true,
      sandbox: "managed",
      sandboxCredentialId: "managed-sandbox",
    },
  });
  expect(result.sent.at(-1)?.body).toMatchObject({
    tasks: [task],
    baseline: true,
    environments: [1],
    models: [{ catalogId: "gpt-6.1-sol", harnesses: ["codex"] }],
  });
});
test("docs run with a PR requests both snapshots and omits the no-docs baseline", async () => {
  const result = await docs(
    ["run", "--paths", "README.md", "--model", "gpt-6.1-sol", "--pr", "17"],
    {
      "GET /repositories/42/pulls/17": { base: { sha }, head: { sha: head } },
      [`GET /repositories/42/compare/${sha}...${head}?per_page=1`]: { merge_base_commit: { sha } },
      [`GET /repositories/42/git/trees/${sha}?recursive=1`]: tree(sha),
      [`GET /repositories/42/git/trees/${head}?recursive=1`]: tree(head),
      [`GET /repositories/42/git/blobs/${head}`]: { encoding: "base64", content: "Yg==" },
    },
  );
  expect(
    result.sent
      .filter((s) => s.method === "POST" && s.path.endsWith("/environments/docs"))
      .map((s) => s.body),
  ).toMatchObject([
    {
      name: expect.stringContaining("Before"),
      archiveSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    },
    {
      name: expect.stringContaining("After"),
      archiveSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    },
  ]);
  expect(result.sent.at(-1)?.body).toMatchObject({ baseline: false, tasks: [task] });
});
test("docs workflow exports approved tasks without submitting a run", async () => {
  const result = await docs(["workflow", "--paths", "README.md", "--model", "gpt-6.1-sol"]);
  expect(result.sent.every((s) => s.method === "GET")).toBe(true);
  const data = result.printed.yaml.match(/run: echo '([^']+)'/)[1];
  expect(JSON.parse(atob(data))).toMatchObject({
    repo: "acme/sdk",
    tasks: ["scn/use"],
    benchmark: "docs-123",
  });
});
test("docs workflow preserves an explicitly supplied legacy generation configuration", async () => {
  const generation = {
    authorModel: "legacy-author",
    verifierModel: "legacy-verifier",
    reasoning: "high",
    modelAccess: "managed",
    sandbox: "docker",
  };
  const result = await docs([
    "workflow",
    "--paths",
    "README.md",
    "--model",
    "comparison-model",
    "--generation",
    JSON.stringify(generation),
  ]);
  const data = result.printed.yaml.match(/run: echo '([^']+)'/)[1];
  expect(JSON.parse(atob(data))).toMatchObject({ generation, sandbox: "docker" });
});
test("no fallback to PR tasks or a repository with a reused name", async () => {
  await expect(
    docs(["run", "--paths", "README.md", "--model", "m"], {
      [`GET ${target}/tasks`]: { tasks: [] },
    }),
  ).rejects.toThrow("Approve");
  await expect(
    docs(["add", "--paths", "README.md", "Do something"], { "GET /repos/acme/sdk": { id: 43 } }),
  ).rejects.toThrow("connected repository");
});

test("Enterprise docs reads require a locally trusted API and keep cloud credentials separate", async () => {
  const api = "https://git.example.com/api/v3";
  process.env.GH_TOKEN = "cloud";
  process.env.GH_ENTERPRISE_TOKEN = "enterprise";
  const calls: string[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input);
    calls.push(url);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer enterprise");
    return Response.json(replies[`GET ${url.slice(api.length)}`]);
  }) as typeof fetch);
  try {
    const read = () => readDocs(api, "acme/sdk", 42, "README.md");
    await expect(read()).rejects.toThrow("GITHUB_API_URL");
    expect(calls).toHaveLength(0);
    process.env.GITHUB_API_URL = `${api}/`;
    expect((await read()).snapshots).toHaveLength(1);
    expect(calls).toEqual([
      `${api}/repos/acme/sdk`,
      `${api}/repositories/42/git/trees/main?recursive=1`,
      `${api}/repositories/42/git/blobs/${sha}`,
    ]);
  } finally {
    spy.mockRestore();
  }
});

test("docs never assumes README in scripts, even if one exists", async () => {
  for (const action of ["add", "run", "workflow"]) {
    await expect(
      docs([action, ...(action === "add" ? ["Build a demo"] : ["--model", "m"])]),
    ).rejects.toThrow("--paths");
  }
});

test("docs picker searches by package and requires explicit selection", async () => {
  const keys = ["\r", "sdk\t\x1b[B\x1b[A\x1b[B", "\t\r"];
  const frames: string[] = [];
  const paths = await selectDocs(
    {
      width: 80,
      render(lines, layout) {
        frames.push([...lines, layout?.problem].join("\n"));
      },
      async keys() {
        return keys.shift() ?? "\x03";
      },
    },
    ["README.md", "packages/cli/docs/", "packages/sdk/docs/", "packages/sdk/README.md"],
  );
  expect(frames[1]).toContain("Press Tab");
  expect(frames[2]).not.toContain("packages/cli");
  expect(paths).toBe("packages/sdk/docs/,packages/sdk/README.md");
});

test("docs workflow keeps explicit nested paths without a root README", async () => {
  const result = await docs(["workflow", "--paths", "packages/sdk/docs", "--model", "m"], {
    "GET /repositories/42/git/trees/main?recursive=1": {
      truncated: false,
      tree: [
        { mode: "100644", path: "packages/sdk/docs/start.md", size: 1, sha },
        { mode: "100644", path: "packages/cli/docs/start.md", size: 1, sha: head },
      ],
    },
  });
  const data = result.printed.yaml.match(/run: echo '([^']+)'/)[1];
  expect(JSON.parse(atob(data)).docs).toEqual(["packages/sdk/docs"]);
  expect(result.sent.some((s) => s.path.endsWith(head))).toBe(false);
});

test("docs picker handles split arrows, SS3 and Alt, and waits after a rejected toggle", async () => {
  const keys = ["\t\x1b[", "B\t\r", "\x1bz\x1b", "O", "B\t\r"];
  const frames: string[] = [];
  const result = await selectDocs(
    {
      width: 80,
      render(lines, layout) {
        frames.push([...lines, layout?.problem].join("\n"));
      },
      async keys() {
        return keys.shift() ?? "\x03";
      },
    },
    ["docs/", "docs/a.md", "other.md"],
  );
  expect(frames[1]).toContain("overlapping");
  expect(result).toBe("docs/,other.md");
});
