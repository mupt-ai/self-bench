import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalArtifactStore } from "../../src/artifacts/local.js";
import { loadConfig } from "../../src/contracts/config/index.js";
import { prepareBatch } from "../../src/generation/batches/start.js";
import { agentScript } from "../../src/generation/pipeline/agent.js";
import { startTaskFromScenario } from "../../src/generation/tasks/scenario-start.js";
import { runCommand } from "../../src/lib/process.js";
import { githubAgentAuth } from "../../src/third_party/github/repository.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("agentScript writes .git-credentials for GHES hosts and falls back to github.com", async () => {
  const script = agentScript({
    workspace: { kind: "clone", commit: "a".repeat(40) },
    extension: "/work/ext.js",
    tools: "bash",
  });
  // Extract the credential setup block up to `git clone` and execute it against a temp HOME.
  const snippet = script.slice(script.indexOf("if [ -n"), script.indexOf("git clone"));
  for (const [repoUrl, expected] of [
    [
      "https://github.enterprise.example/studio/app",
      "https://x-access-token:tok123@github.enterprise.example\n",
    ],
    [
      "https://github.internal:8443/studio/app",
      "https://x-access-token:tok123@github.internal:8443\n",
    ],
    ["https://github.com/org/repo", "https://x-access-token:tok123@github.com\n"],
  ] as const) {
    const home = await mkdtemp(join(tmpdir(), "selfbench-ghes-home-"));
    roots.push(home);
    await runCommand("bash", ["-euo", "pipefail", "-c", snippet], {
      env: { ...process.env, HOME: home, GH_TOKEN: "tok123", SOURCE_REPO_URL: repoUrl },
    });
    expect(await readFile(join(home, ".git-credentials"), "utf8")).toBe(expected);
  }
});

test("GHES batches, scenarios, and agent auth propagate the custom host end to end", async () => {
  const root = await mkdtemp(join(tmpdir(), "selfbench-ghes-agent-"));
  roots.push(root);
  const store = new LocalArtifactStore(root);
  const config = loadConfig({});
  const provenance = await store.put("p.jsonl", Buffer.from("{}\n"), "application/x-ndjson");

  const run = await prepareBatch({
    config,
    artifacts: store,
    repo: {
      id: 1,
      orgId: 1,
      githubId: 10,
      kind: "github",
      fullName: "studio/app",
      defaultBranch: "main",
      private: true,
      connectedBy: { id: 1, login: "avyay" },
      connectedAt: new Date().toISOString(),
      continuous: false,
      agentMinutes: 0,
      gradingHosts: [],
      prBenchmark: true,
      docsCheck: false,
      codeReview: false,
    },
    token: "ghes-secret-token",
    githubUrl: "https://github.enterprise.example",
    githubApiUrl: "https://github.enterprise.example/api/v3",
    candidateCounts: { easy: 1, medium: 0, hard: 0 },
    fetchImpl: (async (url: string | URL | Request) => {
      expect(String(url)).toBe(
        "https://github.enterprise.example/api/v3/repos/studio/app/commits/main",
      );
      return Response.json({ sha: "a".repeat(40) });
    }) as typeof fetch,
  });
  expect(run.repository.url).toBe("https://github.enterprise.example/studio/app");

  expect(githubAgentAuth(run.repository.url, "ghes-secret-token")).toEqual({
    environment: { GH_HOST: "github.enterprise.example" },
    secrets: { GH_TOKEN: "ghes-secret-token", GH_ENTERPRISE_TOKEN: "ghes-secret-token" },
  });
  expect(githubAgentAuth("https://github.com/org/repo", "tok")).toEqual({
    environment: {},
    secrets: { GH_TOKEN: "tok" },
  });

  let scenarioUrl = "";
  await startTaskFromScenario({
    config,
    start: async (_id, input) => {
      scenarioUrl = input.run.repository.url;
    },
    repository: { fullName: "studio/app" },
    githubUrl: "https://github.enterprise.example",
    runId: "scn-1",
    candidate: {
      kind: "scenario",
      candidateId: "scenario-1",
      difficulty: "easy",
      title: "t",
      request: "r",
      provenance,
      baseCommit: "a".repeat(40),
    },
    runProvenance: provenance,
  });
  expect(scenarioUrl).toBe("https://github.enterprise.example/studio/app");
});
