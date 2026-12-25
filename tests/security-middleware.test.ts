import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { Client } from "@temporalio/client";
import { pack } from "tar-stream";
import { sendApiError } from "../src/api/http.js";
import { credentialRoutes } from "../src/api/routes/credentials.js";
import { handleRunArtifactRoute } from "../src/api/routes/run-artifacts.js";
import { handleRunRoute } from "../src/api/routes/runs.js";
import { LocalArtifactStore } from "../src/artifacts/index.js";
import { createRepoStore } from "../src/db/repos.js";
import { createRunStore } from "../src/db/runs.js";
import { createTaskStore } from "../src/db/tasks.js";
import { createUserStore } from "../src/db/users.js";
import { createVault } from "../src/db/vault.js";
import { connectRepo, signedIn } from "./support/sign-in.js";
import {
  type AuthServer,
  fakeGitHub,
  startAuthServer,
  testDatabase,
} from "./support/site-fixture.js";
import { seedTasks } from "./support/task-rows.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function tempArtifacts(prefix: string): Promise<LocalArtifactStore> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return new LocalArtifactStore(dir);
}

async function tarGz(files: Record<string, string>): Promise<Buffer> {
  const archive = pack();
  const chunks: Buffer[] = [];
  archive.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<void>((resolve, reject) => {
    archive.on("end", resolve);
    archive.on("error", reject);
  });
  for (const [name, content] of Object.entries(files)) archive.entry({ name }, content);
  archive.finalize();
  await done;
  return gzipSync(Buffer.concat(chunks));
}

async function startTempServer(handler: RequestListener): Promise<{ origin: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing address");
  return { origin: `http://127.0.0.1:${address.port}` };
}

describe("operator-only /v1/runs routes", () => {
  test("refuses non-operators with 403 and permits operators", async () => {
    const artifacts = await tempArtifacts("v1-runs-operator-");
    await artifacts.put("runs/batch-secret/log.txt", Buffer.from("private log"), "text/plain");
    let operator = false;
    const { origin } = await startTempServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (await handleRunArtifactRoute(request, url, response, { store: artifacts, operator }))
        return;
      if (
        await handleRunRoute(request, url, response, {
          client: {} as Client,
          artifacts,
          batches: undefined,
          statusFor: async (runId) => ({ runId, status: "running" }),
          operator,
        })
      )
        return;
      response.writeHead(404).end();
    });
    for (const [method, path] of [
      ["GET", "/v1/runs"],
      ["GET", "/v1/runs/batch-secret"],
      ["POST", "/v1/runs/batch-secret/cancel"],
      ["GET", "/v1/runs/batch-secret/artifacts?key=runs/batch-secret/log.txt"],
      ["GET", "/v1/runs/batch-secret/bundle?key=runs/batch-secret/bundle.tar.gz"],
    ] as const) {
      expect((await fetch(`${origin}${path}`, { method })).status).toBe(403);
    }
    operator = true;
    expect((await fetch(`${origin}/v1/runs`)).status).toBe(200);
    const artifact = await fetch(
      `${origin}/v1/runs/batch-secret/artifacts?key=runs/batch-secret/log.txt`,
    );
    expect(artifact.status).toBe(200);
    expect(await artifact.text()).toBe("private log");
  });
});

describe("org- and repo-scoped run artifacts and centralized site guards", () => {
  test("serves owned task/batch run artifacts and blocks cross-repo run IDs", async () => {
    const artifacts = await tempArtifacts("repo-run-artifacts-");
    const server: AuthServer = await startAuthServer({
      artifacts,
      fetchImpl: fakeGitHub({
        orgs: ["Mupt-AI"],
        repos: [{ full_name: "Mupt-AI/repo-a" }, { full_name: "Mupt-AI/repo-b" }],
      }).fetch,
    });
    cleanups.push(() => server.stop());
    const headers = await signedIn(server);
    expect((await connectRepo(server, headers, "Mupt-AI/repo-a")).status).toBe(201);
    expect((await connectRepo(server, headers, "Mupt-AI/repo-b")).status).toBe(201);
    const user = await server.users.findByGitHubId(42);
    const org = (await server.users.orgsFor(user?.id ?? 0)).find((o) => o.kind === "org");
    const repoStore = createRepoStore(server.db);
    const repoA = await repoStore.find(org?.id ?? 0, "Mupt-AI/repo-a");
    const repoB = await repoStore.find(org?.id ?? 0, "Mupt-AI/repo-b");
    if (!user || !repoA || !repoB) throw new Error("missing seeded repo");
    await seedTasks(server.db, [
      {
        repoId: repoA.id,
        runId: "pr-task-a",
        candidateId: "cand-a",
        taskId: "task-a",
        pipelineStatus: "accepted",
        difficulty: "easy",
        bundleKey: "runs/pr-task-a/bundle.tar.gz",
      },
      {
        repoId: repoB.id,
        runId: "pr-task-b",
        candidateId: "cand-b",
        taskId: "task-b",
        pipelineStatus: "accepted",
        difficulty: "easy",
        bundleKey: "runs/pr-task-b/bundle.tar.gz",
      },
    ]);
    await createRunStore(server.db).attachRun(repoA.id, "batch-discovery-a", user.id);
    const bundleBytes = await tarGz({ "harbor-task/instruction.md": "solve it\n" });
    await artifacts.put("runs/pr-task-a/bundle.tar.gz", bundleBytes, "application/gzip");
    await artifacts.put(
      "runs/batch-discovery-a/discovery.log",
      Buffer.from("shard-output"),
      "text/plain",
    );
    await artifacts.put("runs/pr-task-b/secret.log", Buffer.from("other-repo"), "text/plain");
    const baseA = "/api/orgs/mupt-ai/repos/Mupt-AI/repo-a/runs";
    const ownBundle = await server.request(
      `${baseA}/pr-task-a/bundle?key=${encodeURIComponent("runs/pr-task-a/bundle.tar.gz")}`,
      { headers },
    );
    expect(ownBundle.status).toBe(200);
    expect(await ownBundle.json()).toMatchObject({
      files: [{ path: "harbor-task/instruction.md", text: "solve it\n" }],
    });
    // A task's bundle is rewritten as it is served, so it comes whole from any offset.
    const offset = `${baseA}/pr-task-a/artifacts?key=runs/pr-task-a/bundle.tar.gz&start=10`;
    const whole = await (await server.request(offset, { headers })).bytes();
    expect(Buffer.from(Bun.gunzipSync(whole)).toString()).toContain("solve it");
    const ownBatchArtifact = await server.request(
      `${baseA}/batch-discovery-a/artifacts?key=${encodeURIComponent("runs/batch-discovery-a/discovery.log")}`,
      { headers },
    );
    expect(ownBatchArtifact.status).toBe(200);
    expect(ownBatchArtifact.headers.get("cache-control")).toBe("no-store");
    expect(await ownBatchArtifact.text()).toBe("shard-output");
    // Cross-repo IDOR attempt: repo A cannot read repo B's run; key mismatch returns 400.
    expect(
      (
        await server.request(
          `${baseA}/pr-task-b/artifacts?key=${encodeURIComponent("runs/pr-task-b/secret.log")}`,
          { headers },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await server.request(
          `${baseA}/pr-task-a/artifacts?key=${encodeURIComponent("runs/pr-task-b/secret.log")}`,
          { headers },
        )
      ).status,
    ).toBe(400);
  });

  test("enforces same-origin CSRF and no-store across site API routes", async () => {
    const server: AuthServer = await startAuthServer({
      artifacts: await tempArtifacts("site-csrf-"),
      fetchImpl: fakeGitHub({
        orgs: ["Mupt-AI"],
        repos: [{ full_name: "Mupt-AI/self-bench" }],
      }).fetch,
    });
    cleanups.push(() => server.stop());
    const headers = await signedIn(server);
    const me = await server.request("/api/me", { headers: { cookie: headers.cookie } });
    expect(me.status).toBe(200);
    expect(me.headers.get("cache-control")).toBe("no-store");
    const reposList = await server.request("/api/orgs/mupt-ai/repos", {
      headers: { cookie: headers.cookie },
    });
    expect(reposList.status).toBe(200);
    expect(reposList.headers.get("cache-control")).toBe("no-store");
    const crossSiteConnect = await server.request("/api/orgs/mupt-ai/repos", {
      method: "POST",
      headers: {
        cookie: headers.cookie,
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ fullName: "Mupt-AI/self-bench" }),
    });
    expect(crossSiteConnect.status).toBe(403);
    expect(crossSiteConnect.headers.get("cache-control")).toBe("no-store");
    expect((await connectRepo(server, headers)).status).toBe(201);
    const user = await server.users.findByGitHubId(42);
    const org = (await server.users.orgsFor(user?.id ?? 0)).find((o) => o.kind === "org");
    const repo = await createRepoStore(server.db).find(org?.id ?? 0, "Mupt-AI/self-bench");
    if (!repo) throw new Error("missing repo");
    await seedTasks(server.db, [
      {
        repoId: repo.id,
        runId: "run-csrf",
        candidateId: "cand-csrf",
        taskId: "task-csrf",
        pipelineStatus: "accepted",
        difficulty: "easy",
      },
    ]);
    const crossSiteDelete = await server.request(
      "/api/orgs/mupt-ai/repos/Mupt-AI/self-bench/tasks/run-csrf/task-csrf",
      { method: "DELETE", headers: { cookie: headers.cookie, origin: "https://evil.example" } },
    );
    expect(crossSiteDelete.status).toBe(403);
    expect(await createTaskStore(server.db).find(repo.id, "run-csrf", "task-csrf")).toBeDefined();
  });
});

describe("error classification in route handlers", () => {
  test("unexpected DB failures in credentials propagate as 500 instead of 400", async () => {
    const db = await testDatabase();
    cleanups.push(() => db.close());
    const users = createUserStore(db.db, { secret: "test-secret-for-errors-0123456789abcdef" });
    const user = await users.upsert({
      githubId: 7,
      login: "alice",
      token: "tok",
      scopes: "repo",
      orgs: [],
    });
    const vault = createVault(db.db, "a".repeat(64));
    const brokenVault = {
      ...vault,
      credentials: {
        ...vault.credentials,
        list: async () => {
          throw new Error("postgres connection reset by peer");
        },
      },
    };
    const { origin } = await startTempServer(async (request, response) => {
      try {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const handled = await credentialRoutes(
          {
            users,
            vault: brokenVault,
            publicUrl: "http://127.0.0.1",
            dariLinkApp: null,
          } as unknown as Parameters<typeof credentialRoutes>[0],
          request,
          url,
          response,
          user,
        );
        if (!handled) response.writeHead(404).end();
      } catch (error) {
        sendApiError(response, error);
      }
    });
    const outage = await fetch(`${origin}/api/orgs/alice/credentials`);
    expect(outage.status).toBe(500);
    expect(await outage.json()).toEqual({ error: "internal server error" });
    const missing = await fetch(
      `${origin}/api/orgs/alice/credentials/${crypto.randomUUID()}/delete`,
      { method: "POST", headers: { origin: "http://127.0.0.1" } },
    );
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: "Credential not found" });
  });
});
