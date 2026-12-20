import { expect, test } from "bun:test";
import { stageBrowserDocs } from "../src/api/routes/docs-source.js";
import { createEncryptedRecords } from "../src/db/encrypted-records.js";
import { createRepoStore } from "../src/db/repos.js";
import { createUserStore } from "../src/db/users.js";
import { jobPath, type Snapshot } from "../src/generation/suggestions/store.js";
import { signToken } from "../src/lib/signed-token.js";
import { testAuthConfig, testDatabase } from "./support/site-fixture.js";

test("web job after disconnect: only its scoped worker can stage docs; reopened records contain the snapshot, not OAuth", async () => {
  const database = await testDatabase();
  try {
    const { db } = database;
    const users = createUserStore(db, { secret: testAuthConfig.sessionSecret });
    const user = await users.upsert({
      githubId: 31,
      login: "demo",
      token: "fake-oauth",
      scopes: "",
      orgs: [],
    });
    const [org] = await users.orgsFor(user.id);
    if (!org) throw Error("Missing org");
    const repo = await createRepoStore(db).connect({
      orgId: org.id,
      githubId: 83,
      fullName: "demo/tool",
      defaultBranch: "main",
      private: false,
      connectedBy: user.id,
      list: "docs-checks",
    });
    const key = {
      orgId: org.id,
      repoId: repo.id,
      id: crypto.randomUUID(),
      runId: "suggest-42",
      expires: Date.now() + 60000,
    };
    const records = () => createEncryptedRecords(db, "a".repeat(64));
    const source = "organizations/1/docs-sources/suggest-42";
    await records().write(
      jobPath(key),
      {
        status: "reading",
        deadline: Date.now() + 60000,
        runId: key.runId,
        repo: repo.fullName,
        source,
        browserUser: 31,
        paths: "docs",
      },
      0,
    );
    let calls = 0;
    const fetchImpl = (async (url: string) => {
      calls++;
      if (url.endsWith("/repos/demo/tool"))
        return Response.json({ id: 83, name: "tool", full_name: "demo/tool" });
      if (url.includes("/git/trees/"))
        return Response.json({
          truncated: false,
          tree: [{ path: "docs/usage.md", size: 1, mode: "100644", sha: "a".repeat(40) }],
        });
      return Response.json({ encoding: "base64", content: "YQ==" });
    }) as unknown as typeof fetch;
    const call = (scope: string, overrides = {}) =>
      stageBrowserDocs(`Bearer ${signToken({ ...key, ...overrides }, "secret", scope)}`, "secret", {
        db,
        auth: testAuthConfig,
        fetchImpl,
        records: records(),
        users,
      });
    expect((await call("")).status).toBe(403);
    expect((await call("docs-source", { expires: 1 })).status).toBe(403);
    expect((await call("docs-source", { runId: "other" })).status).toBe(403);
    expect(calls).toBe(0);
    expect(await call("docs-source")).toEqual({ status: 200, body: { ok: true } });
    expect(calls).toBe(3);
    const saved = await records().read<Snapshot>(source);
    expect(saved?.value).toEqual({ archive: expect.any(String), fileCount: 1 });
  } finally {
    await database.close();
  }
});
