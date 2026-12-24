import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { onList, REPO_LISTS, type RepoListFlags } from "../../src/contracts/repo-lists.js";
import { createRepoStore } from "../../src/db/repos.js";
import { createUserStore } from "../../src/db/users.js";
import { signedIn } from "../support/sign-in.js";
import {
  type AuthServer,
  type FakeGitHubOptions,
  fakeGitHub,
  startAuthServer,
  type TestDatabase,
  testAuthConfig,
  testDatabase,
} from "../support/site-fixture.js";

let server: AuthServer | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
});

async function bootSignedIn(github: FakeGitHubOptions) {
  const hub = fakeGitHub(github);
  server = await startAuthServer({ config: testAuthConfig, fetchImpl: hub.fetch });
  return { site: server, hub, headers: await signedIn(server) };
}

describe("connected repos routes", () => {
  test("connects a repo the token can read, once, and lists it for the org", async () => {
    const { site, headers } = await bootSignedIn({
      orgs: ["Mupt-AI"],
      repos: [{ full_name: "Mupt-AI/self-bench", private: true }],
    });
    const empty = await site.request("/api/orgs/mupt-ai/repos", { headers });
    expect(await empty.json()).toEqual({ repos: [] });

    const created = await site.request("/api/orgs/mupt-ai/repos", {
      method: "POST",
      headers,
      body: JSON.stringify({ fullName: "mupt-ai/self-bench" }),
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      repo: {
        fullName: "Mupt-AI/self-bench",
        defaultBranch: "main",
        private: true,
        connectedBy: "avyay",
      },
    });
    const again = await site.request("/api/orgs/mupt-ai/repos", {
      method: "POST",
      headers,
      body: JSON.stringify({ fullName: "Mupt-AI/self-bench" }),
    });
    expect(again.status).toBe(200);
    const list = (await (await site.request("/api/orgs/mupt-ai/repos", { headers })).json()) as {
      repos: { fullName: string }[];
    };
    expect(list.repos.map((repo) => repo.fullName)).toEqual(["Mupt-AI/self-bench"]);
  });

  test("allows public repos from anywhere, refuses foreign private ones, bad names, and foreign orgs", async () => {
    const { site, headers } = await bootSignedIn({
      orgs: ["Mupt-AI"],
      repos: [{ full_name: "someone/else", private: true }, { full_name: "posthog/posthog" }],
    });
    const post = (org: string, fullName: string) =>
      site.request(`/api/orgs/${org}/repos`, {
        method: "POST",
        headers,
        body: JSON.stringify({ fullName }),
      });
    expect((await post("mupt-ai", "Mupt-AI/missing")).status).toBe(404);
    expect((await post("mupt-ai", "someone/else")).status).toBe(400);
    expect((await post("mupt-ai", "posthog/posthog")).status).toBe(201);
    expect((await post("mupt-ai", "not a repo")).status).toBe(400);
    expect((await post("other-org", "someone/else")).status).toBe(404);
    expect((await post("avyay", "someone/else")).status).toBe(201);
  });

  test("keeps connections to the same public repository isolated by workspace", async () => {
    const { site, headers } = await bootSignedIn({
      orgs: ["Mupt-AI"],
      repos: [{ full_name: "Mupt-AI/self-bench", private: false }],
    });
    const connect = (org: string) =>
      site.request(`/api/orgs/${org}/repos`, {
        method: "POST",
        headers,
        body: JSON.stringify({ fullName: "Mupt-AI/self-bench" }),
      });
    const personal = await connect("avyay");
    expect(personal.status).toBe(201);
    const organization = await connect("mupt-ai");
    expect(organization.status).toBe(201);
    const listed = await site.request("/api/orgs/mupt-ai/repos", { headers });
    expect(await listed.json()).toMatchObject({ repos: [{ fullName: "Mupt-AI/self-bench" }] });
    await site.request("/api/orgs/mupt-ai/repos/Mupt-AI/self-bench", {
      method: "DELETE",
      headers,
    });
    const preserved = await site.request("/api/orgs/avyay/repos", { headers });
    expect(await preserved.json()).toMatchObject({ repos: [{ fullName: "Mupt-AI/self-bench" }] });
  });

  test("changes a repo's settings", async () => {
    const { site, headers } = await bootSignedIn({ orgs: [], repos: [{ full_name: "avyay/x" }] });
    const created = await site.request("/api/orgs/avyay/repos", {
      method: "POST",
      headers,
      body: JSON.stringify({ fullName: "avyay/x" }),
    });
    expect(await created.json()).toMatchObject({ repo: { continuous: false, agentMinutes: 40 } });
    const patch = (body: unknown) =>
      site.request("/api/orgs/avyay/repos/avyay/x", {
        method: "PATCH",
        headers,
        body: JSON.stringify(body),
      });
    const on = await patch({ continuous: true });
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ repo: { continuous: true, agentMinutes: 40 } });
    const longer = await patch({ agentMinutes: 60 });
    expect(await longer.json()).toMatchObject({ repo: { continuous: true, agentMinutes: 60 } });
    // Pasted addresses become their hosts, and each is kept once.
    const sites = await patch({ gradingHosts: ["https://Example.com/page", "example.com"] });
    expect(await sites.json()).toMatchObject({
      repo: { agentMinutes: 60, gradingHosts: ["example.com"] },
    });
    for (const bad of [
      { continuous: "yes" },
      { agentMinutes: 9 },
      { agentMinutes: 91 },
      { agentMinutes: 45.5 },
      { agentMinutes: "60" },
      { gradingHosts: "example.com" },
      { gradingHosts: ["localhost"] },
      { gradingHosts: ["10.0.0.1"] },
      { gradingHosts: ["*.example.com"] },
      { gradingHosts: Array.from({ length: 21 }, (_, i) => `h${i}.example.com`) },
      { private: false },
      {},
    ])
      expect((await patch(bad)).status).toBe(400);
    const read = await site.request("/api/orgs/avyay/repos/avyay/x", { headers });
    expect(await read.json()).toMatchObject({ repo: { continuous: true, agentMinutes: 60 } });
    const missing = await site.request("/api/orgs/avyay/repos/avyay/none", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ continuous: true }),
    });
    expect(missing.status).toBe(404);
  });

  test("disconnects by name", async () => {
    const { site, headers } = await bootSignedIn({ orgs: [], repos: [{ full_name: "avyay/x" }] });
    await site.request("/api/orgs/avyay/repos", {
      method: "POST",
      headers,
      body: JSON.stringify({ fullName: "avyay/x" }),
    });
    const gone = await site.request("/api/orgs/avyay/repos/avyay/x", { method: "DELETE", headers });
    expect(gone.status).toBe(200);
    expect(
      (await site.request("/api/orgs/avyay/repos/avyay/x", { method: "DELETE", headers })).status,
    ).toBe(404);
    expect(await (await site.request("/api/orgs/avyay/repos", { headers })).json()).toEqual({
      repos: [],
    });
  });
});

describe("Code Generation, Documentation Review, and Code Review lists", () => {
  test("a repository joins and leaves each list on its own, and goes once none holds it", async () => {
    const { site, headers } = await bootSignedIn({ orgs: [], repos: [{ full_name: "avyay/x" }] });
    const connect = (list?: string) =>
      site.request("/api/orgs/avyay/repos", {
        method: "POST",
        headers,
        body: JSON.stringify({ fullName: "avyay/x", ...(list ? { list } : {}) }),
      });
    const leave = (list?: string) =>
      site.request(`/api/orgs/avyay/repos/avyay/x${list ? `?list=${list}` : ""}`, {
        method: "DELETE",
        headers,
      });
    const lists = async () => {
      const reply = await (await site.request("/api/orgs/avyay/repos", { headers })).json();
      return (reply as { repos: RepoListFlags[] }).repos.map((repo) =>
        REPO_LISTS.filter((list) => onList(repo, list)),
      );
    };

    const docs = await connect("docs-checks");
    expect(docs.status).toBe(201);
    expect(await docs.json()).toMatchObject({
      repo: {
        prBenchmark: false,
        docsCheck: true,
        docsDataset: expect.stringMatching(/^evals\/docs-[a-f0-9]{20}$/),
      },
    });
    expect((await connect("docs-checks")).status).toBe(200);

    const benchmark = await connect();
    expect(benchmark.status).toBe(201);
    expect(await lists()).toEqual([["pr-benchmarks", "docs-checks"]]);

    expect((await leave("docs-checks")).status).toBe(200);
    expect(await lists()).toEqual([["pr-benchmarks"]]);
    expect((await leave("docs-checks")).status).toBe(404);

    expect((await connect("everything")).status).toBe(400);
    expect((await leave("everything")).status).toBe(400);

    // Code Review neither needs Code Generation nor keeps a repository on it.
    expect((await connect("code-review")).status).toBe(201);
    expect((await leave()).status).toBe(200);
    expect(await lists()).toEqual([["code-review"]]);
    expect((await leave("code-review")).status).toBe(200);
    expect(await lists()).toEqual([]);
  });
});

describe("postgres repo store", () => {
  let database: TestDatabase;
  beforeAll(async () => {
    database = await testDatabase();
  });
  afterAll(async () => {
    await database.close();
  });

  test("connects, lists newest first, dedupes by GitHub id, and disconnects", async () => {
    const users = createUserStore(database.db, { secret: testAuthConfig.sessionSecret });
    const user = await users.upsert({
      githubId: 1,
      login: "avyay",
      token: "t",
      scopes: "",
      orgs: [{ githubId: 10, login: "Mupt-AI", role: "admin" }],
    });
    const org = (await users.orgsFor(user.id)).find((candidate) => candidate.kind === "org");
    if (!org) throw new Error("org missing");
    let clock = new Date("2026-09-04T10:00:00Z");
    const store = createRepoStore(database.db, { now: () => clock });
    const base = { orgId: org.id, defaultBranch: "main", private: false, connectedBy: user.id };
    await store.connect({ ...base, githubId: 100, fullName: "Mupt-AI/a" });
    clock = new Date("2026-09-04T11:00:00Z");
    const second = await store.connect({ ...base, githubId: 101, fullName: "Mupt-AI/b" });
    expect(second).toMatchObject({
      fullName: "Mupt-AI/b",
      connectedBy: { id: user.id, login: "avyay" },
      connectedAt: "2026-09-04T11:00:00.000Z",
    });
    const renamed = await store.connect({ ...base, githubId: 100, fullName: "Mupt-AI/a-renamed" });
    expect(renamed.id).toBe((await store.find(org.id, "mupt-ai/a-renamed"))?.id ?? -1);
    expect((await store.list(org.id)).map((repo) => repo.fullName)).toEqual([
      "Mupt-AI/b",
      "Mupt-AI/a-renamed",
    ]);
    expect((await store.update(org.id, "mupt-ai/b", { continuous: true }))?.continuous).toBe(true);
    expect((await store.find(org.id, "Mupt-AI/b"))?.continuous).toBe(true);
    expect(await store.update(org.id, "mupt-ai/nope", { continuous: true })).toBeUndefined();
    expect(await store.disconnect(org.id, "MUPT-AI/B")).toBe(true);
    expect(await store.disconnect(org.id, "MUPT-AI/B")).toBe(false);
    expect((await store.list(org.id)).map((repo) => repo.fullName)).toEqual(["Mupt-AI/a-renamed"]);
  });

  test("never creates an eval over a name a repository of either kind holds", async () => {
    const users = createUserStore(database.db, { secret: testAuthConfig.sessionSecret });
    const user = await users.upsert({
      githubId: 2,
      login: "evals-owner",
      token: "t",
      scopes: "",
      orgs: [{ githubId: 20, login: "Evals-Org", role: "admin" }],
    });
    const org = (await users.orgsFor(user.id)).find((candidate) => candidate.kind === "org");
    if (!org) throw new Error("org missing");
    const store = createRepoStore(database.db);
    // A GitHub repository connected under the reserved owner before evals existed.
    await store.connect({
      orgId: org.id,
      githubId: 200,
      fullName: "Evals/data-import-bugs",
      defaultBranch: "main",
      private: false,
      connectedBy: user.id,
    });
    const eval_ = { orgId: org.id, createdBy: user.id };
    expect(await store.createEval({ ...eval_, slug: "data-import-bugs" })).toBeUndefined();
    const created = await store.createEval({ ...eval_, slug: "csv-import" });
    expect(created).toMatchObject({ kind: "eval", githubId: null, fullName: "evals/csv-import" });
    expect(await store.createEval({ ...eval_, slug: "csv-import" })).toBeUndefined();
  });
});
